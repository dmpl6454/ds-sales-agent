import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openOutreachDb, seedTarget } from './helpers/outreach-db'

process.env.DEEPSEEK_API_KEY = ''
const enrich = vi.fn()
vi.mock('@/detection/enrichHandle', () => ({ enrichHandle: (h: string) => enrich(h) }))
const db = await openOutreachDb('name-search')
const { prisma } = await import('@/lib/db')
const { foundAccounts, handlesToTry, nameSearchPass, readNames, resetNameSearchForTests } = await import('@/detection/nameSearch')
const { graphCooldown, graphUsagePct, readOfficialAccount, resetGraphStateForTests } = await import('@/detection/graphFeed')
const { setIgTransportForTests } = await import('@/detection/igHttp')
const { discoverOfficialPages, resetOfficialDiscoveryMemory } = await import('@/detection/officialDiscovery')

const PUB = { handle: 'watcher', displayName: 'Watcher' }
const accounts = new Map<string, { name: string; followers: number }>()
let asked: string[] = []
let usage = 5
let answer: (h: string) => { status: number; body: unknown } | null = () => null
function online(names: unknown) {
  vi.stubEnv('DEEPSEEK_API_KEY', 'k')
  vi.stubEnv('META_GRAPH_TOKEN', 'secret-token')
  vi.stubEnv('META_IG_USER_ID', '1')
  vi.stubGlobal('fetch', async () =>
    names === null
      ? new Response('', { status: 500 })
      : new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ accounts: names }) } }] })))
  setIgTransportForTests(async (url) => {
    const h = /username\(([^)]+)\)/.exec(decodeURIComponent(url))![1]!
    asked.push(h)
    const a = accounts.get(h)
    const { status, body } = answer(h) ?? (a
      ? { status: 200, body: { business_discovery: { username: h, name: a.name, followers_count: a.followers } } }
      : { status: 400, body: { error: { code: 110, error_subcode: 2207013, message: 'Invalid user id' } } })
    const text = JSON.stringify(body)
    return { status, ok: status === 200, header: (n) => (n === 'x-app-usage' ? JSON.stringify({ call_count: usage }) : null), text: async () => text, json: async () => body }
  })
}
async function post(id: string, caption: string, extra: Record<string, unknown> = {}) {
  await prisma.detectedCampaign.create({
    data: {
      id, shortcode: `S${id}`, permalink: '', targetId: 'tgt-watcher', caption, postedAt: new Date(Date.now() - 3600_000), verdict: 'CAMPAIGN',
      confidence: 90, signals: '[]', brands: '[]', taggedAccounts: '[]', ...extra,
    } as never,
  })
}
beforeEach(async () => {
  for (const m of ['auditLog', 'detectedCampaign', 'outreachPair', 'brandLookup', 'targetAccount'] as const) {
    await (prisma[m] as unknown as { deleteMany: () => Promise<unknown> }).deleteMany()
  }
  await prisma.targetAccount.create({ data: { id: 'tgt-watcher', handle: 'watcher', displayName: 'Watcher', kind: 'CHANNEL', role: 'WATCH', detectorKey: 'semantic' } as never })
  accounts.clear()
  asked = []
  usage = 5
  answer = () => null
  enrich.mockReset()
  resetNameSearchForTests()
  resetGraphStateForTests()
  resetOfficialDiscoveryMemory()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  setIgTransportForTests()
})
afterAll(async () => db.close(prisma))

describe('reading the names', () => {
  it('keeps only names that are in the post, never the publisher, and only real handles', () => {
    const got = readNames(
      JSON.stringify({ accounts: [
        { name: 'KVN Productions', handles: ['@KVN.Productions', 'not a handle', 7] },
        { name: 'Invented Ltd', handles: ['x'] }, { name: 'Watcher', handles: [] }, { name: 'KVN  productions' }, null,
      ] }),
      'produced by #KVNProductions on Watcher', PUB)
    expect(got).toEqual([{ name: 'KVN Productions', handles: ['kvn.productions'] }])
    expect(readNames('nope', '', PUB)).toBeNull()
    expect(readNames('{}', '', PUB)).toBeNull()
  })
  it('tries the suggested handles first, and never more than seven', () => {
    const t = handlesToTry({ name: 'Vicco Labs', handles: ['viccolabs', 'vicco'] })
    expect(t.slice(0, 3)).toEqual(['viccolabs', 'vicco', 'viccolabsofficial'])
    expect(t).toHaveLength(7)
  })
})

describe('Meta’s answer about one account', () => {
  it('found, none and no answer are three different things, and the token never leaves', async () => {
    online([])
    accounts.set('real', { name: 'Real', followers: 9 })
    expect(await readOfficialAccount('real')).toMatchObject({ kind: 'found', name: 'Real', followers: 9, usagePct: 5 })
    expect((await readOfficialAccount('ghost')).kind).toBe('none')
    answer = () => ({ status: 500, body: { error: { code: 1, message: 'broken secret-token' } } })
    expect(await readOfficialAccount('real')).toMatchObject({ kind: 'unclear', why: expect.not.stringContaining('secret-token') })
    answer = () => ({ status: 200, body: { business_discovery: { username: 'other', name: 'Real' } } })
    expect((await readOfficialAccount('real')).kind).toBe('unclear')
  })
  it('a rate limit pauses the path', async () => {
    online([])
    answer = () => ({ status: 400, body: { error: { code: 4, message: 'limit' } } })
    expect((await readOfficialAccount('real')).kind).toBe('stop')
    expect(graphCooldown().open).toBe(false)
    asked = []
    await readOfficialAccount('real')
    expect(asked).toEqual([])
  })
  it('an error about one handle never pauses the read detection uses; a cut-off 429 does', async () => {
    online([])
    answer = () => ({ status: 400, body: { error: { code: 10, message: 'no permission' } } })
    expect((await readOfficialAccount('real')).kind).toBe('unclear')
    expect(graphCooldown().open).toBe(true)
    setIgTransportForTests(async () => { throw Object.assign(new Error('socket hang up'), { answerStatus: 429 }) })
    expect((await readOfficialAccount('real')).kind).toBe('stop')
    expect(graphCooldown().open).toBe(false)
  })
  it('reads both of Meta’s usage headers', () => {
    expect(graphUsagePct(['{"call_count":12,"total_time":31}', '{"9":[{"type":"instagram","call_count":44,"estimated_time_to_regain_access":90}]}', null, 'x'])).toBe(44)
  })
})

describe('a pass', () => {
  it('does nothing on a host without the official read', async () => {
    await post('1', 'Lenskart sale')
    expect((await nameSearchPass()).stopped).toMatch(/not configured/)
  })
  it('finds the account once, and never asks again', async () => {
    await post('1', 'New frames from Lenskart are here')
    accounts.set('lenskart', { name: 'LENSKART', followers: 2_000_000 })
    online([{ name: 'Lenskart', handles: ['lenskart'] }])
    const s = await nameSearchPass()
    expect(s).toMatchObject({ nameNobody: 1, postsRead: 1, namesSearched: 1, stopped: null })
    expect(s.found).toMatchObject([{ handle: 'lenskart', campaignId: '1' }])
    expect(asked).toEqual(['lenskart'])
    expect(await nameSearchPass()).toMatchObject({ postsRead: 0, calls: 0 })
  })
  it('searches names the model knows before the ones it does not, whatever the post order', async () => {
    await post('1', 'Unknown Helpline and Lenskart')
    online([{ name: 'Unknown Helpline', handles: [] }, { name: 'Lenskart', handles: ['lenskart'] }])
    await nameSearchPass()
    expect(asked[0]).toBe('lenskart')
    expect(asked.slice(-3)).toEqual(['unknownhelpline', 'unknownhelplineofficial', 'unknownhelplineindia'])
  })
  it('prefers the Indian page of a global brand', async () => {
    await post('1', 'The new Motorola is here')
    accounts.set('motorola', { name: 'Motorola', followers: 753_387 }).set('motorolain', { name: 'Motorola India', followers: 300_000 })
    online([{ name: 'Motorola', handles: ['motorolaindia', 'motorola'] }])
    expect((await nameSearchPass()).found.map((f) => f.handle)).toEqual(['motorolain', 'motorola'])
  })
  it('refuses a namesake and a tiny account', async () => {
    await post('1', 'Philips India launch')
    accounts.set('philips', { name: 'Philips', followers: 900_000 }).set('philipsindia', { name: 'Philips India', followers: 40 })
    online([{ name: 'Philips India', handles: ['philips', 'philipsindia'] }])
    expect((await nameSearchPass()).found).toEqual([])
  })
  it('spends nothing on a company already held, a blocked one included', async () => {
    await seedTarget(prisma, { handle: 'lenskart', displayName: 'Lenskart', optedOut: true })
    await post('1', 'Lenskart sale')
    online([{ name: 'Lenskart', handles: [] }])
    expect(await nameSearchPass()).toMatchObject({ alreadyOurs: 1, calls: 0 })
  })
  it('a failed read or a cut-short search stores no answer', async () => {
    await post('1', 'Lenskart sale')
    online(null)
    await nameSearchPass()
    expect(await prisma.auditLog.count()).toBe(0)
    resetNameSearchForTests()
    online([{ name: 'Lenskart', handles: [] }])
    usage = 60
    expect(await nameSearchPass()).toMatchObject({ namesSearched: 0, namesWaiting: 1, calls: 1, stopped: expect.stringMatching(/60%/) })
    expect(await prisma.auditLog.count({ where: { action: 'name.searched-2' } })).toBe(0)
  })
  it('one handle with no usable answer does not hold up the next name, now or next pass', async () => {
    await post('1', 'Badco Foods and Lenskart')
    accounts.set('lenskart', { name: 'Lenskart', followers: 2_000_000 })
    online([{ name: 'Badco Foods', handles: ['badco'] }, { name: 'Lenskart', handles: ['lenskart'] }])
    answer = (h) => (h === 'badco' ? { status: 500, body: { error: { code: 1, message: 'x' } } } : null)
    expect((await nameSearchPass()).found).toMatchObject([{ handle: 'lenskart' }])
    asked = []
    await nameSearchPass()
    expect(asked).toEqual([])
  })
  it('a post the model refuses does not hold up the others', async () => {
    for (let i = 0; i < 7; i++) await post(String(i), i === 0 ? 'refuse me' : 'Lenskart sale')
    online([])
    const good = globalThis.fetch
    let calls = 0
    vi.stubGlobal('fetch', async (u: string, init: { body: string }) => {
      calls += 1
      return init.body.includes('refuse me') ? new Response('', { status: 400 }) : good(u, init)
    })
    expect((await nameSearchPass()).postsRead).toBe(6)
    calls = 0
    await nameSearchPass()
    expect(calls).toBe(0)
  })
  it('keeps an answer that was complete when the allowance ran low', async () => {
    await post('1', 'Lenskart sale')
    accounts.set('lenskart', { name: 'Lenskart', followers: 2_000_000 })
    online([{ name: 'Lenskart', handles: ['lenskart'] }])
    usage = 60
    expect(await nameSearchPass()).toMatchObject({ namesSearched: 1, stopped: expect.stringMatching(/60%/) })
  })
  it('a guess at another company we hold does not mean we hold this one', async () => {
    await seedTarget(prisma, { handle: 'zeemusiccompany', displayName: 'Zee Music Company' })
    await post('1', 'Zee Studios presents')
    accounts.set('zeestudiosofficial', { name: 'Zee Studios', followers: 3_000_000 })
    online([{ name: 'Zee Studios', handles: ['zeemusiccompany', 'zeestudiosofficial'] }])
    expect((await nameSearchPass()).found).toMatchObject([{ handle: 'zeestudiosofficial' }])
    expect(asked).toEqual(['zeestudiosofficial'])
  })
  it('stays inside its request limit', async () => {
    for (let i = 0; i < 6; i++) await post(String(i), 'Alpha Foods, Bravo Foods, Carol Foods, Delta Foods')
    online(['Alpha', 'Bravo', 'Carol', 'Delta'].map((n) => ({ name: `${n} Foods`, handles: [`${n.toLowerCase()}x`] })))
    const s = await nameSearchPass()
    expect(s.calls).toBeLessThanOrEqual(14)
    expect(s.namesWaiting).toBe(2)
  })
})

describe('the Mac', () => {
  async function found() {
    await post('1', 'Lenskart sale')
    accounts.set('lenskart', { name: 'Lenskart', followers: 2_000_000 })
    online([{ name: 'Lenskart', handles: ['lenskart'] }])
    await nameSearchPass()
  }
  const run = async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'] })
    const p = discoverOfficialPages({ maxLookups: 10 })
    const t = setInterval(() => void vi.advanceTimersByTimeAsync(10_000), 1)
    try { return await p } finally { clearInterval(t); vi.useRealTimers() }
  }
  it('adds a found account only with its blue tick, carrying the post', async () => {
    await found()
    enrich.mockResolvedValue({ reachable: true, isVerified: true, fullName: 'Lenskart', followers: null, status: null, reason: null })
    expect((await run()).created).toBe(1)
    expect(await prisma.targetAccount.findUnique({ where: { handle: 'lenskart' } })).toMatchObject({ role: 'PROSPECT', isVerified: true, discoveredFromCampaignId: '1', followerCount: 2_000_000 })
  })
  it('adds ONE account per name, however many carry it with a blue tick', async () => {
    await post('1', 'New song from Tips Music')
    accounts.set('tipsmusic', { name: 'Tips Music', followers: 9_000 }).set('tipsmusicindia', { name: 'Tips Music India', followers: 5_000 })
    online([{ name: 'Tips Music', handles: [] }])
    expect((await nameSearchPass()).found).toHaveLength(2)
    enrich.mockImplementation(async (h: string) => ({ reachable: true, isVerified: true, fullName: accounts.get(h)?.name ?? 'Tips Music India Pvt', followers: null, status: null, reason: null }))
    expect((await run()).created).toBe(1)
    expect((await run()).created).toBe(0)
  })
  it('a post since called ordinary brings nobody', async () => {
    await found()
    await prisma.detectedCampaign.update({ where: { id: '1' }, data: { verdict: 'ORGANIC' } })
    expect(await run()).toMatchObject({ looked: 0, created: 0 })
  })
  it('never offers the platform itself, an answer stored earlier included', async () => {
    await post('1', 'Follow Lenskart on Instagram')
    accounts.set('instagram', { name: 'Instagram', followers: 9e8 })
    online([{ name: 'Instagram', handles: ['instagram'] }, { name: 'Lenskart', handles: ['instagram'] }])
    await nameSearchPass()
    expect(asked).not.toContain('instagram')
    await prisma.auditLog.create({ data: { actor: 'x', action: 'name.searched-2', entity: 'x', detail: JSON.stringify([{ name: 'Instagram', handle: 'instagram', campaignId: '1', shortcode: 'S1' }]) } })
    expect((await foundAccounts()).found.map((f) => f.handle)).not.toContain('instagram')
  })
  it('no blue tick: not added, and remembered', async () => {
    await found()
    enrich.mockResolvedValue({ reachable: true, isVerified: false, fullName: 'Lenskart', followers: null, status: null, reason: null })
    expect((await run()).created).toBe(0)
    expect(await prisma.brandLookup.findUnique({ where: { handle: 'lenskart' } })).toMatchObject({ isVerified: false })
  })
  it('a closed door stops the pass without judging the account', async () => {
    await found()
    enrich.mockResolvedValue({ reachable: false, isVerified: null, fullName: null, followers: null, status: 429, reason: 'HTTP 429' })
    expect(await run()).toMatchObject({ created: 0, looked: 1, haltedEarly: true })
    expect((await foundAccounts()).found).toHaveLength(1)
  })
  it('guesses only a little while the server is searching', async () => {
    await found()
    for (let i = 0; i < 5; i++) await post(`g${i}`, 'x', { brands: JSON.stringify([`Brand Number ${i}`]) })
    enrich.mockResolvedValue({ reachable: false, isVerified: null, fullName: null, followers: null, status: 404, reason: 'HTTP 404' })
    expect((await run()).looked).toBe(5)
  })
})

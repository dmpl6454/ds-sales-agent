import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openOutreachDb, seedPair, seedPost, seedSender, seedTarget, seedVariants, setSetting } from './helpers/outreach-db'

/** A podcaster tagged on a film's promotion is not the film (22 Dec). Through the REAL planner. */
vi.mock('@/detection/igHttp', async (o) => ({
  ...(await o<typeof import('@/detection/igHttp')>()),
  igGet: async () => {
    throw new Error('network')
  },
}))
process.env.DEEPSEEK_API_KEY = ''
process.env.DRY_RUN = 'false'
process.env.MAX_TOTAL_SENDS = 'unlimited'
process.env.HOOK_MAX_AGE_HOURS = '72'
process.env.DETECTION_CUTOFF = ''

const db = await openOutreachDb('recipient-check')
const { prisma } = await import('@/lib/db')
const { runOutreach } = await import('@/outreach/plan')
const { allowRecipient, checkRecipient, readAnswer, resetCheckRestForTests } = await import('@/outreach/recipientCheck')
const { introTemplateKey, personalise } = await import('@/outreach/introTokens')
const { SINGLE_TEMPLATE_MIDDLE } = await import('@/outreach/fleetTemplate')

const ago = (h: number) => new Date(Date.now() - h * 3600_000)
let asked: { account: { handle: string }; caption: string }[] = []
/** Stands in for the model. A null answer is a failed call. */
function model(answer: (facts: { account: { handle: string }; caption: string }) => string | null) {
  asked = []
  vi.stubEnv('DEEPSEEK_API_KEY', 'k')
  vi.stubGlobal('fetch', async (_u: string, init: { body: string }) => {
    const facts = JSON.parse(JSON.parse(init.body).messages[1].content)
    if (!facts.account) return new Response(JSON.stringify({ choices: [{ message: { content: '{"opening":""}' } }] }))
    asked.push(facts)
    const a = answer(facts)
    if (a === null) return new Response('no credit', { status: 402 })
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ promotes: 'Haiwaan', part: 'podcast host', answer: a }) } }] }))
  })
}

let channel = ''
let senderId = ''
beforeEach(async () => {
  for (const m of ['auditLog', 'outreachAttempt', 'outreachPair', 'detectedCampaign', 'messageVariant', 'targetAccount', 'senderAccount', 'setting'] as const) {
    await (prisma[m] as unknown as { deleteMany: () => Promise<unknown> }).deleteMany()
  }
  resetCheckRestForTests()
  const s = await seedSender(prisma, { handle: 'alpha' })
  senderId = s.id
  await seedVariants(prisma, s.id)
  channel = (await seedTarget(prisma, { handle: 'rivalpage', role: 'WATCH', kind: 'CHANNEL', displayName: 'Rival Page' })).id
  for (const [handle, displayName] of [['beerbiceps', 'Ranveer Allahbadia'], ['kvnprod', 'KVN Productions']] as const) {
    const t = await seedTarget(prisma, { handle, displayName })
    await seedPair(prisma, s.id, t.id)
  }
  await seedPost(prisma, { shortcode: 'P1', channelId: channel, postedAt: ago(5), caption: 'Haiwaan by @kvnprod, on the podcast with @beerbiceps', brands: '["Haiwaan"]' })
  await setSetting(prisma, 'recipientCheck', 'true')
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
afterAll(async () => db.close(prisma))

const filmOnly = (f: { account: { handle: string } }) => (f.account.handle === 'kvnprod' ? 'yes' : 'no')
const waiting = async () =>
  (await prisma.outreachAttempt.findMany({ where: { status: 'READY' }, include: { pair: { include: { target: true } } } })).map((a) => a.pair.target.handle).sort()
const target = (handle: string) => prisma.targetAccount.findUniqueOrThrow({ where: { handle } })

describe('the answer', () => {
  it('is one of three words, or nothing', () => {
    expect(readAnswer('{"answer":"yes","part":"producer"}')).toEqual({ answer: 'yes', why: 'producer' })
    for (const bad of ['', '{}', '{"answer":"Yes, probably"}', '{"answer":true}']) expect(readAnswer(bad), bad).toBeNull()
  })
})

describe('the planner', () => {
  it('writes to the producer and not to the podcaster who promoted the film', async () => {
    model(filmOnly)
    const { outcomes } = await runOutreach()
    expect(await waiting()).toEqual(['kvnprod'])
    expect(outcomes.find((o) => o.pairKey.includes('beerbiceps'))).toMatchObject({
      skipReason: 'not-part-of-the-promotion',
      skipDetail: expect.stringContaining('podcast host'),
    })
  })
  it('holds when it cannot tell', async () => {
    model(() => 'unsure')
    await runOutreach()
    expect(await waiting()).toEqual([])
  })
  it('a failed call writes nothing, stores nothing, and is asked again', async () => {
    model(() => null)
    const { outcomes } = await runOutreach()
    expect(await waiting()).toEqual([])
    expect(outcomes.some((o) => o.skipReason === 'recipient-not-checked-yet')).toBe(true)
    expect(await prisma.auditLog.count({ where: { action: 'recipient.checked' } })).toBe(0)
    resetCheckRestForTests()
    model(filmOnly)
    await runOutreach()
    expect(await waiting()).toEqual(['kvnprod'])
  })
  it('asks once per post and remembers', async () => {
    model(filmOnly)
    await runOutreach()
    expect(asked).toHaveLength(2)
    await runOutreach()
    expect(asked).toHaveLength(2)
  })
  it('removes a draft already waiting, and leaves one a person prepared', async () => {
    await setSetting(prisma, 'recipientCheck', 'false')
    await runOutreach()
    expect(await waiting()).toEqual(['beerbiceps', 'kvnprod'])
    await setSetting(prisma, 'recipientCheck', 'true')
    const draft = await prisma.outreachAttempt.findFirstOrThrow({ where: { pair: { target: { handle: 'beerbiceps' } } } })
    const prepared = await prisma.auditLog.create({ data: { actor: 'a@b.c', action: 'ondemand.prepared', entity: `OutreachAttempt:${draft.id}` } })
    model(filmOnly)
    await runOutreach()
    expect(await waiting()).toEqual(['beerbiceps', 'kvnprod'])
    await prisma.auditLog.delete({ where: { id: prepared.id } })
    await runOutreach()
    expect(await waiting()).toEqual(['kvnprod'])
    expect((await prisma.outreachAttempt.findUniqueOrThrow({ where: { id: draft.id } })).status).toBe('SKIPPED')
  })
  it('somebody part of ANOTHER post is written to, and only that post is spoken of', async () => {
    await seedPost(prisma, { shortcode: 'P2', channelId: channel, postedAt: ago(9), caption: 'New show by @beerbiceps', brands: '["The Ranveer Show"]', taggedAccounts: '["beerbiceps"]' })
    await setSetting(prisma, introTemplateKey('bollywood'), personalise(SINGLE_TEMPLATE_MIDDLE)!)
    model((f) => (f.account.handle === 'kvnprod' || f.caption.startsWith('New show') ? 'yes' : 'no'))
    await runOutreach()
    const d = await prisma.outreachAttempt.findFirstOrThrow({ where: { status: 'READY', pair: { target: { handle: 'beerbiceps' } } } })
    expect(d.campaignId).toBe('c_P2')
    /* And the next pass keeps it: a draft written after the check is never swept by it. */
    await runOutreach()
    expect((await prisma.outreachAttempt.findUniqueOrThrow({ where: { id: d.id } })).status).toBe('READY')
  })
  it('a person can allow somebody', async () => {
    model(filmOnly)
    await allowRecipient('beerbiceps', 'cli:x')
    await runOutreach()
    expect(await waiting()).toEqual(['beerbiceps', 'kvnprod'])
    const d = await prisma.outreachAttempt.findFirstOrThrow({ where: { pair: { target: { handle: 'beerbiceps' } } } })
    expect(d.campaignId).toBeNull()
    await runOutreach()
    expect(await waiting()).toEqual(['beerbiceps', 'kvnprod'])
  })
})

describe('checkRecipient', () => {
  it('a follow-up is decided by the posts it could name', async () => {
    await seedPost(prisma, { shortcode: 'P2', channelId: channel, postedAt: ago(9), caption: 'New show by @beerbiceps', brands: '[]' })
    model((f) => (f.caption.startsWith('New show') ? 'yes' : 'no'))
    const t = await target('beerbiceps')
    expect((await checkRecipient(t, { calls: 9 }, ['c_P1'])).state).toBe('held')
    expect((await checkRecipient(t, { calls: 9 })).state).toBe('ok')
  })
  it('stops at the budget and says it is not finished', async () => {
    model(() => 'yes')
    expect((await checkRecipient(await target('kvnprod'), { calls: 0 })).state).toBe('unchecked')
    expect(asked).toHaveLength(0)
  })
  it('somebody with no paid post at all was a person’s choice', async () => {
    const t = await seedTarget(prisma, { handle: 'imported', displayName: 'Imported Co' })
    model(() => 'no')
    expect((await checkRecipient(await target(t.handle), { calls: 9 })).state).toBe('ok')
  })
})

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { openOutreachDb, seedDelivery, seedPair, seedReply, seedSender, seedTarget, seedVariants } from './helpers/outreach-db'

process.env.DEEPSEEK_API_KEY = ''
const db = await openOutreachDb('reply-sort')
const { prisma } = await import('@/lib/db')
const { readKind, resetReplySortForTests, sortReplies } = await import('@/notify/replySort')
const { answersByMessage, buildReplyRates, ratesText } = await import('@/notify/replyRates')
const { alertEmail, alertParams } = await import('@/notify/replyAlerts')
const { buildDailyReport, reportEmail } = await import('@/notify/dailyReport')
const { NETWORK_LINE } = await import('@/outreach/introTokens')

const now = new Date()
const ago = (d: number) => new Date(now.getTime() - d * 24 * 3600_000)
let asked = 0
function model(kind: (reply: string) => string | null) {
  asked = 0
  vi.stubEnv('DEEPSEEK_API_KEY', 'k')
  vi.stubGlobal('fetch', async (_u: string, init: { body: string }) => {
    asked += 1
    const k = kind(JSON.parse(JSON.parse(init.body).messages[1].content).reply)
    if (k === null) return new Response('', { status: 500 })
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ kind: k }) } }] }))
  })
}
beforeEach(async () => {
  for (const m of ['auditLog', 'outreachAttempt', 'outreachPair', 'messageVariant', 'targetAccount', 'senderAccount'] as const) {
    await (prisma[m] as unknown as { deleteMany: () => Promise<unknown> }).deleteMany()
  }
  resetReplySortForTests()
})
afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
})
afterAll(async () => db.close(prisma))

describe('sorting', () => {
  it('accepts only our own words for it', () => {
    expect(readKind('{"kind":"price"}')).toBe('price')
    for (const bad of ['', '{}', '{"kind":"Price"}', '{"kind":"spam"}']) expect(readKind(bad)).toBeNull()
  })
  it('asks once per reply, again when the words change, and never about a wordless one', async () => {
    model(() => 'price')
    const r = { attemptId: 'a', from: 'x', text: 'rates?' }
    expect((await sortReplies([r, { attemptId: 'b', from: 'x', text: null }])).size).toBe(1)
    await sortReplies([r])
    expect(asked).toBe(1)
    await sortReplies([{ ...r, text: 'no thanks' }])
    expect(asked).toBe(2)
  })
  it('a failed call leaves it unsorted and stores nothing', async () => {
    model(() => null)
    expect((await sortReplies([{ attemptId: 'a', from: 'x', text: 'hi' }])).size).toBe(0)
    expect(await prisma.auditLog.count()).toBe(0)
  })
  it('the label leads both alerts, and an unsorted reply reads as before', () => {
    const r = { targetHandle: 'x', targetName: null, senderHandle: 'p', replyText: 'rates?', threadUrl: null }
    expect(alertParams({ ...r, kind: 'price' })[2]).toBe('[ASKING OUR PRICE] rates?')
    expect(alertEmail({ ...r, kind: 'automatic' }).subject).toMatch(/^\[AUTOMATIC REPLY\] Instagram reply/)
    expect(alertParams(r)[2]).toBe('rates?')
    expect(alertEmail({ ...r, kind: 'other' }).subject).toMatch(/^Instagram reply/)
  })
})

describe('which message a reply answers', () => {
  const m = (id: string, d: number) => ({ id, pairId: 'p', page: '', type: '', recipient: '', sentAt: ago(d) })
  it('is the last one sent before it, within a week', () => {
    const got = answersByMessage([m('old', 20), m('new', 10)], [{ pairId: 'p', at: ago(9), kind: 'no' }])
    expect([...got]).toEqual([['new', 'no']])
    expect(answersByMessage([m('old', 20)], [{ pairId: 'p', at: ago(9), kind: 'no' }]).size).toBe(0)
    expect(answersByMessage([m('new', 5)], [{ pairId: 'p', at: ago(9), kind: 'no' }]).size).toBe(0)
    expect(answersByMessage([m('new', 5)], [{ pairId: 'q', at: ago(4), kind: 'no' }]).size).toBe(0)
  })
  it('a person answering after the autoresponder counts as a person', () => {
    const got = answersByMessage([m('a', 5)], [{ pairId: 'p', at: ago(4), kind: 'automatic' }, { pairId: 'p', at: ago(3), kind: 'price' }])
    expect(got.get('a')).toBe('price')
  })
})

describe('the reports', () => {
  it('count people, not autoresponders, and put buyers first', async () => {
    const s = await seedSender(prisma, { handle: 'alpha' })
    await seedVariants(prisma, s.id)
    const say = async (handle: string, sent: number, reply: string | null, body = 'Hi, old words') => {
      const t = await seedTarget(prisma, { handle, displayName: handle })
      const p = await seedPair(prisma, s.id, t.id)
      const a = await seedDelivery(prisma, { pairId: p.id, sentAt: ago(sent), touchNumber: 1, body })
      if (reply) await seedReply(prisma, { attemptId: a.id, repliedAt: now, replyPostedAt: ago(sent - 0.1), replyText: reply })
    }
    await say('auto', 5, 'Thanks for contacting us')
    await say('buyer', 5, 'rates?')
    await say('silent', 5, null, `Hi, new. ${NETWORK_LINE}`)
    await say('echo', 5, 'Hi, old words')
    await say('fresh', 1, 'rates?')
    model((r) => (r === 'rates?' ? 'price' : 'automatic'))

    const r = await buildReplyRates(30, now)
    expect(r.total).toMatchObject({ sent: 4, replied: 1, leads: 1, automatic: 1 })
    expect(r.tooNew).toBe(1)
    expect(r.groups[0]!.rows.map((x) => [x.label, x.sent, x.replied])).toEqual([
      ['First message, old wording', 3, 1],
      ['First message, new wording, no campaign', 1, 0],
    ])
    const text = ratesText(r)
    expect(text).toContain('4 sent, 1 replied (25.0%), 1 interested or asking price (25.0%), 1 automatic — too few to judge')

    const day = await buildDailyReport(now)
    expect(day.replyLines.map((l) => l.kind)).toEqual(['price', 'price', 'automatic'])
    expect(reportEmail(day).text).toContain('Asking our price: 2')
  })
  it('nothing sent is a report, not a crash', async () => {
    expect(ratesText(await buildReplyRates(30, now))).toContain('0 sent')
  })
})

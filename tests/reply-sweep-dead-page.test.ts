import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/**
 * 21 NOV 2026: A RECIPIENT WHOSE PROFILE IS GONE MUST NOT BE RE-READ EVERY HALF HOUR.
 *
 * MEASURED on the sending Mac: totalfilmii→rakeshmadha1 and bollywoodpaparazzii→rakeshmadha1
 * were opened every 30 minutes (96-97 unreadable reads a day), each a Chrome launch on a revenue
 * profile, because readThread's page-gone outcome never reached the sweep's rest. It rests the
 * RECIPIENT a day now — so one page's finding spares the other pages, inside the same run too.
 * Same harness as reply-sweep-door-cooldown.test.ts.
 *
 * When the inbox route cannot confirm who a conversation is with, the read refuses and never
 * stamps `replyCheckedAt` — correctly. But the sweep re-selects every never-checked pair on
 * every run and ranks them first, and its budget is four reads a run every half hour. A
 * door-less recipient the ring fanned out to four or five pages would therefore hold the whole
 * budget forever: zero real reply reads, and dozens of inbox-route drives a day from revenue
 * accounts. Rules 26/36 — a guard that yields to the work it guards starves — one door along.
 *
 * So a refused pair rests a day (the shared `lookupCooldown` memory), is COUNTED in `deferred`
 * while it rests, and is forgotten by its next successful read. Driven here through the real
 * `checkForReplies` with the database and the browser mocked at the module boundary.
 */

const openAndReadThread = vi.fn()
const findMany = vi.fn()
const update = vi.fn()

vi.mock('@/lib/env', () => ({ env: { SEND_ENABLED: true } }))
vi.mock('@/outreach/activeDevice', () => ({ thisMacRole: async () => ({ active: true }) }))
vi.mock('@/outreach/shutdown', () => ({ browserShutdownRequested: () => false }))
vi.mock('@/lib/logger', () => ({ log: { info: vi.fn(), step: vi.fn(), warn: vi.fn(), error: vi.fn(), alarm: vi.fn() } }))
vi.mock('@/outreach/browser/profile', () => ({ profileStatus: () => ({ dir: '/tmp/p', hasSession: true }) }))
vi.mock('@/outreach/browser/readThread', () => ({ openAndReadThread: (...a: unknown[]) => openAndReadThread(...a) }))
vi.mock('@/outreach/browser/inboxScan', () => ({ scanInbox: vi.fn() }))
vi.mock('@/outreach/challenge', () => ({ markChallenged: vi.fn() }))
vi.mock('@/lib/db', () => ({
  prisma: {
    // No sender to scan an inbox for, so the inbox phase is a no-op and this is about the threads.
    senderAccount: { findMany: async () => [] },
    targetAccount: { findMany: async () => [] },
    outreachAttempt: {
      findMany: (...a: unknown[]) => findMany(...a),
      findFirst: async () => null,
      update: (...a: unknown[]) => update(...a),
      updateMany: async () => ({ count: 0 }),
    },
    // `checkConversation` reads `reply.replaced` rows back as known texts (review of C2, finding B).
    auditLog: { create: vi.fn(), findMany: async () => [], findFirst: async () => null },
    $transaction: async () => [],
  },
}))

const { checkForReplies, resetReplySweepMemory } = await import('@/outreach/replyCheck')

/** The dead recipient has TWO pages writing to it; both were written to more recently, so they rank first. */
function row(pairId: string, sender: string, target: string, sentAt: string) {
  return {
    id: `att_${pairId}`,
    pairId,
    replyCheckedAt: null,
    sentAt: new Date(sentAt),
    pair: { senderId: `send_${sender}`, targetId: `targ_${target}`, sender: { handle: sender }, target: { handle: target } },
  }
}
const ROWS = [
  row('P1', 'totalfilmii', 'gonepage', '2026-11-20T10:00:00Z'),
  row('P2', 'bollywoodpaparazzii', 'gonepage', '2026-11-20T09:30:00Z'),
  row('Q', 'bollywoodchronicle', 'normal', '2026-11-20T09:00:00Z'),
]

let pageBack = false
const reads = () => openAndReadThread.mock.calls.map((c) => `${c[0] as string}→${c[1] as string}`)

beforeEach(() => {
  resetReplySweepMemory()
  pageBack = false
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-11-21T06:00:00Z'))
  findMany.mockReset().mockImplementation(async (q: { where: Record<string, unknown> }) =>
    q.where.repliedAt === null && 'OR' in q.where ? ROWS : [],
  )
  update.mockReset().mockResolvedValue({})
  openAndReadThread.mockReset().mockImplementation(async (_sender: string, target: string) =>
    target === 'gonepage' && !pageBack
      ? { ok: false, reason: 'unreadable', detail: 'the profile page reads "Sorry, this page isn\'t available"', pageGone: true }
      : { ok: true, messages: [], url: 'https://x' },
  )
})

afterEach(() => {
  vi.useRealTimers()
})

describe('a recipient whose page is gone rests a day, across every page, counted', () => {
  it('opens the dead page ONCE in a run, then not at all inside the day, while others are still read', async () => {
    const first = await checkForReplies()
    // The first page finds it gone; the second page of the same recipient is spared in the same run.
    expect(reads()).toEqual(['totalfilmii→gonepage', 'bollywoodchronicle→normal'])
    expect(first.unreadable).toBe(1)
    expect(first.deferred).toBe(1)
    // Never a verdict: nothing is stamped for the dead recipient's pairs.
    expect(update.mock.calls.some((c) => JSON.stringify(c).includes('att_P'))).toBe(false)

    openAndReadThread.mockClear()
    vi.setSystemTime(new Date('2026-11-21T06:30:00Z'))
    const second = await checkForReplies()
    expect(reads()).toEqual(['bollywoodchronicle→normal'])
    expect(second.deferred).toBe(2)
  })

  it('is retried after a day, and a successful read forgets the rest', async () => {
    await checkForReplies()
    openAndReadThread.mockClear()
    vi.setSystemTime(new Date('2026-11-22T07:00:00Z'))
    pageBack = true
    const later = await checkForReplies()
    expect(reads()).toContain('totalfilmii→gonepage')
    expect(reads()).toContain('bollywoodpaparazzii→gonepage')
    expect(later.deferred).toBe(0)

    openAndReadThread.mockClear()
    vi.setSystemTime(new Date('2026-11-22T07:30:00Z'))
    const after = await checkForReplies()
    expect(after.deferred).toBe(0)
    expect(reads()).toEqual(['totalfilmii→gonepage', 'bollywoodpaparazzii→gonepage', 'bollywoodchronicle→normal'])
  })

  it('an unreadable read WITHOUT pageGone does not rest the recipient', async () => {
    openAndReadThread.mockImplementation(async () => ({ ok: false, reason: 'unreadable', detail: 'layout changed' }))
    await checkForReplies()
    openAndReadThread.mockClear()
    const second = await checkForReplies()
    expect(reads()).toHaveLength(3)
    expect(second.deferred).toBe(0)
  })
})

import { prisma } from '@/lib/db'
import { DELIVERED_STATUSES } from '@/lib/constants'
import { istHourOfDay } from '@/lib/time'
import { statesNetworkSize } from '@/outreach/introTokens'
import { REPLY_KINDS, sortReplies, type ReplyKind } from './replySort'

/**
 * WHICH MESSAGES GET ANSWERED (22 Dec, Sudhanshu: "more reply and conversion"). Reads only.
 *
 * A reply belongs to the last message that page had sent them when they wrote it, if it came within
 * REPLY_WINDOW_DAYS. The window is the same for every message, or an old one would look better
 * merely for having waited longer. Messages younger than SETTLE_DAYS are left out: 78% of replies
 * came within a day and 90% within a week (measured 18 Nov), so a day-old message is not a no.
 */
export const REPLY_WINDOW_DAYS = 7
export const SETTLE_DAYS = 2
/** Below this many messages a rate is one or two people's mood. */
export const ENOUGH = 50
const DAY = 24 * 3600_000

export interface SentMessage {
  id: string
  pairId: string
  page: string
  sentAt: Date
  type: string
  recipient: string
}
export interface FoundReply {
  pairId: string
  at: Date
  /** null = not sorted, or a reply with no words. */
  kind: ReplyKind | null
}
export interface RateRow {
  label: string
  sent: number
  /** Answered by a person, as far as we can tell. */
  replied: number
  /** Asking our price, or interested. */
  leads: number
  /** Answered only by an autoresponder. */
  automatic: number
}
export interface ReplyRates {
  days: number
  tooNew: number
  unsorted: number
  total: RateRow
  groups: { title: string; rows: RateRow[] }[]
  kinds: { kind: ReplyKind; count: number }[]
}

/** PURE. The best reply each message got. */
export function answersByMessage(messages: readonly SentMessage[], replies: readonly FoundReply[]): Map<string, ReplyKind | null> {
  const byPair = new Map<string, SentMessage[]>()
  for (const m of messages) byPair.set(m.pairId, [...(byPair.get(m.pairId) ?? []), m])
  const rank = (k: ReplyKind | null) => (k === null ? REPLY_KINDS.indexOf('other') : REPLY_KINDS.indexOf(k))
  const out = new Map<string, ReplyKind | null>()
  for (const r of replies) {
    const last = (byPair.get(r.pairId) ?? [])
      .filter((m) => m.sentAt <= r.at)
      .sort((a, b) => b.sentAt.getTime() - a.sentAt.getTime())[0]
    if (!last || r.at.getTime() - last.sentAt.getTime() > REPLY_WINDOW_DAYS * DAY) continue
    const have = out.get(last.id)
    if (have === undefined || rank(r.kind) < rank(have)) out.set(last.id, r.kind)
  }
  return out
}

/** PURE. */
export function countRates(messages: readonly SentMessage[], answers: ReadonlyMap<string, ReplyKind | null>, by: (m: SentMessage) => string): RateRow[] {
  const rows = new Map<string, RateRow>()
  for (const m of messages) {
    const label = by(m)
    const row = rows.get(label) ?? { label, sent: 0, replied: 0, leads: 0, automatic: 0 }
    row.sent += 1
    const a = answers.get(m.id)
    if (a === 'automatic') row.automatic += 1
    else if (a !== undefined) row.replied += 1
    if (a === 'price' || a === 'interested') row.leads += 1
    rows.set(label, row)
  }
  return [...rows.values()].sort((a, b) => b.sent - a.sent || a.label.localeCompare(b.label))
}

function timeOfDay(at: Date): string {
  const h = istHourOfDay(at)
  if (h < 6) return 'Night (before 6 am)'
  if (h < 12) return 'Morning (6 am–12)'
  if (h < 17) return 'Afternoon (12–5 pm)'
  return 'Evening (after 5 pm)'
}

export async function buildReplyRates(days: number, now: Date = new Date()): Promise<ReplyRates> {
  const from = new Date(now.getTime() - days * DAY)
  const settled = new Date(now.getTime() - SETTLE_DAYS * DAY)
  const rows = await prisma.outreachAttempt.findMany({
    where: { status: { in: [...DELIVERED_STATUSES] }, sentAt: { gte: from } },
    select: {
      id: true, pairId: true, sentAt: true, touchNumber: true, campaignId: true, renderedBody: true,
      pair: { select: { sender: { select: { handle: true } }, target: { select: { handle: true } } } },
    },
  })
  const replyRows = await prisma.outreachAttempt.findMany({
    where: { repliedAt: { gte: from } },
    select: { id: true, pairId: true, repliedAt: true, replyPostedAt: true, replyText: true, pair: { select: { target: { select: { handle: true } } } } },
  })
  const people = new Set(
    (await prisma.brandLookup.findMany({ where: { kind: 'PERSON' }, select: { handle: true } })).map((r) => r.handle),
  )
  /* Our own words echoed back are not a reply — the alerts' rule. */
  const ours = new Set(rows.map((r) => `${r.pairId}|${r.renderedBody.trim()}`))
  const real = replyRows.filter((r) => !ours.has(`${r.pairId}|${(r.replyText ?? '').trim()}`))
  const kinds = await sortReplies(real.map((r) => ({ attemptId: r.id, from: r.pair.target.handle, text: r.replyText })))

  const messages = rows.map((r): SentMessage => {
    const fresh = statesNetworkSize(r.renderedBody)
    return {
      id: r.id,
      pairId: r.pairId,
      page: `@${r.pair.sender.handle}`,
      sentAt: r.sentAt!,
      type:
        r.touchNumber > 1 ? 'Follow-up'
        : !fresh ? 'First message, old wording'
        : r.campaignId ? 'First message, new wording, names a campaign'
        : 'First message, new wording, no campaign',
      recipient: people.has(r.pair.target.handle) ? 'People' : 'Companies',
    }
  })
  /* Attributed over EVERY message, so a reply to a too-new one is not credited to the one before it. */
  const answers = answersByMessage(
    messages,
    real.map((r) => ({ pairId: r.pairId, at: r.replyPostedAt ?? r.repliedAt!, kind: kinds.get(r.id) ?? null })),
  )
  const counted = messages.filter((m) => m.sentAt <= settled)
  const total = countRates(counted, answers, () => 'All messages')[0] ?? { label: 'All messages', sent: 0, replied: 0, leads: 0, automatic: 0 }
  const seen = new Map<ReplyKind, number>()
  let unsorted = 0
  for (const m of counted) {
    const a = answers.get(m.id)
    if (a === null) unsorted += 1
    else if (a !== undefined) seen.set(a, (seen.get(a) ?? 0) + 1)
  }
  return {
    days,
    tooNew: messages.length - counted.length,
    unsorted,
    total,
    groups: [
      { title: 'By type of message', rows: countRates(counted, answers, (m) => m.type) },
      { title: 'By page', rows: countRates(counted, answers, (m) => m.page) },
      { title: 'By who we wrote to', rows: countRates(counted, answers, (m) => m.recipient) },
      { title: 'By time sent', rows: countRates(counted, answers, (m) => timeOfDay(m.sentAt)) },
    ],
    kinds: REPLY_KINDS.filter((k) => seen.has(k)).map((kind) => ({ kind, count: seen.get(kind)! })),
  }
}

const pct = (n: number, of: number): string => (of === 0 ? '-' : `${((n / of) * 100).toFixed(1)}%`)
const KIND_WORDS: Record<ReplyKind, string> = {
  price: 'asking our price',
  interested: 'interested',
  selling: 'selling to us',
  other: 'other',
  no: 'not interested',
  automatic: 'automatic only',
}

/** PURE. */
export function ratesText(r: ReplyRates): string {
  const line = (x: RateRow) =>
    `  ${x.label}: ${x.sent} sent, ${x.replied} replied (${pct(x.replied, x.sent)}), ${x.leads} interested or asking price (${pct(x.leads, x.sent)})` +
    (x.automatic > 0 ? `, ${x.automatic} automatic` : '') +
    (x.sent < ENOUGH ? ' — too few to judge' : '')
  const out = [`REPLY RATES, last ${r.days} days`, '', line(r.total).trim()]
  if (r.kinds.length > 0) out.push(`What the replies were: ${r.kinds.map((k) => `${k.count} ${KIND_WORDS[k.kind]}`).join(', ')}${r.unsorted > 0 ? `, ${r.unsorted} not sorted` : ''}`)
  for (const g of r.groups) if (g.rows.length > 0) out.push('', g.title, ...g.rows.map(line))
  out.push(
    '',
    `Only replies within ${REPLY_WINDOW_DAYS} days of a message count. "Replied" leaves out automatic replies.`,
    ...(r.tooNew > 0 ? [`${r.tooNew} messages from the last ${SETTLE_DAYS} days are not counted yet: people need time to answer.`] : []),
    'A chat nobody has re-read since our message can hold a reply we have not found, so real rates may be higher.',
  )
  return out.join('\n')
}

/**
 * The order the dispatcher offers waiting drafts in — fair across PAGES, not oldest-first.
 *
 * 6 Dec 2026, Sudhanshu: "all messages is going from bollywood chronicle, balance this out
 * with all 5 accounts". The loop sends the FIRST draft in its list that passes every check,
 * one per tick. Ordered by `queuedAt` alone, one page's old backlog (chronicle's ~250 drafts,
 * released by `materialAllowanceAtSend` = false) sat in front of every other page's drafts,
 * so chronicle took every tick until its daily cap and the other four waited behind it.
 *
 * Now: drafts are interleaved one per page per round — every page's oldest draft before any
 * page's second — and within a round the page that delivered LEAST RECENTLY goes first (a
 * page that never delivered first of all; a tie goes to whose draft has waited longest).
 * Within one page the incoming order (oldest-first, from the query) is kept. A page whose
 * draft is held simply yields the tick to the next page, exactly as before.
 *
 * Changes ORDER only: nothing is added, dropped or allowed that the gate would refuse.
 * PURE — no clock, no database.
 */
export function fairOrder<T>(
  waiting: readonly T[],
  senderOf: (a: T) => string,
  lastDeliveredBySender: ReadonlyMap<string, Date>,
): T[] {
  const bySender = new Map<string, T[]>()
  const firstSeen = new Map<string, number>()
  waiting.forEach((a, i) => {
    const s = senderOf(a)
    const list = bySender.get(s)
    if (list) list.push(a)
    else {
      bySender.set(s, [a])
      firstSeen.set(s, i)
    }
  })
  const senders = [...bySender.keys()].sort((a, b) => {
    const ta = lastDeliveredBySender.get(a)?.getTime() ?? -Infinity
    const tb = lastDeliveredBySender.get(b)?.getTime() ?? -Infinity
    if (ta !== tb) return ta - tb
    return firstSeen.get(a)! - firstSeen.get(b)!
  })
  const out: T[] = []
  for (let round = 0; out.length < waiting.length; round++) {
    for (const s of senders) {
      const a = bySender.get(s)![round]
      if (a !== undefined) out.push(a)
    }
  }
  return out
}

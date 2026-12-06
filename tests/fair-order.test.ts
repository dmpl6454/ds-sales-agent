import { describe, it, expect } from 'vitest'
import { fairOrder } from '@/outreach/fairOrder'

const d = (m: number) => new Date(Date.UTC(2026, 11, 6, 0, m))
const a = (id: string, senderId: string, q: number) => ({ id, senderId, queuedAt: d(q) })

describe('fairOrder — one page\'s old backlog must not take every tick', () => {
  it('interleaves pages instead of draining the oldest page first (the 6 Dec case)', () => {
    const waiting = [
      a('c1', 'chronicle', 1), a('c2', 'chronicle', 2), a('c3', 'chronicle', 3),
      a('t1', 'totalfilmii', 50), a('p1', 'paparazzii', 60), a('t2', 'totalfilmii', 70),
    ]
    const last = new Map([['chronicle', d(100)]]) // chronicle just sent; the others never
    const ids = fairOrder(waiting, (x) => x.senderId, last).map((x) => x.id)
    expect(ids[0]).not.toBe('c1')
    expect(ids.slice(0, 3).sort()).toEqual(['c1', 'p1', 't1'])
    expect(ids).toEqual(['t1', 'p1', 'c1', 't2', 'c2', 'c3'])
  })

  it('the page that delivered least recently goes first', () => {
    const waiting = [a('x', 'A', 1), a('y', 'B', 2)]
    const last = new Map([['A', d(90)], ['B', d(10)]])
    expect(fairOrder(waiting, (x) => x.senderId, last).map((x) => x.id)).toEqual(['y', 'x'])
  })

  it('within one page the incoming (oldest-first) order is kept, and nothing is dropped or duplicated', () => {
    const waiting = [a('b1', 'B', 3), a('a1', 'A', 5), a('b2', 'B', 9)]
    const out = fairOrder(waiting, (x) => x.senderId, new Map())
    expect(out.filter((x) => x.senderId === 'B').map((x) => x.id)).toEqual(['b1', 'b2'])
    expect(out.map((x) => x.id).sort()).toEqual(['a1', 'b1', 'b2'])
  })

  it('an empty queue stays empty', () => {
    expect(fairOrder([] as { senderId: string }[], (x) => x.senderId, new Map())).toEqual([])
  })
})

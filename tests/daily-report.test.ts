import { describe, expect, it } from 'vitest'
import { reportEmail, type DailyReport } from '@/notify/dailyReport'

const base: DailyReport = {
  day: '2026-12-22',
  label: '22 Dec',
  sent: 0,
  replies: 0,
  perPage: [],
  replyLines: [],
  waitingNow: 0,
  failedToday: 0,
}

describe('daily report email', () => {
  it('states sent and replies in the subject and body', () => {
    const r: DailyReport = {
      ...base,
      sent: 47,
      replies: 3,
      perPage: [
        { page: 'bollywoodchronicle', sent: 30, replies: 2 },
        { page: 'totalfilmii', sent: 17, replies: 1 },
      ],
      replyLines: [
        { target: 'mynykaa', targetName: 'Nykaa', page: 'bollywoodchronicle', text: 'Please share rates', link: 'https://www.instagram.com/direct/t/1' },
        { target: 'x_y', targetName: 'x_y', page: 'totalfilmii', text: null, link: null },
      ],
      waitingNow: 12,
      failedToday: 1,
    }
    const { subject, text } = reportEmail(r)
    expect(subject).toBe('Daily report 22 Dec: 47 messages sent, 3 replies')
    expect(text).toContain('Messages sent:  47')
    expect(text).toContain('Replies found:  3')
    expect(text).toContain('@bollywoodchronicle: 30 sent, 2 replies')
    expect(text).toContain('2 replies')
    expect(text).toContain('1 reply')
    expect(text).not.toContain('replys')
    expect(text).toContain('Nykaa (@mynykaa) to @bollywoodchronicle: "Please share rates"')
    expect(text).toContain('@x_y to @totalfilmii: (no text')
    expect(text).toContain('https://www.instagram.com/x_y/')
    expect(text).toContain('Waiting to be sent now: 12')
    expect(text).toContain('failed): 1')
  })

  it('a quiet day says zero rather than nothing', () => {
    const { subject, text } = reportEmail(base)
    expect(subject).toBe('Daily report 22 Dec: 0 messages sent, 0 replies')
    expect(text).toContain('Messages sent:  0')
    expect(text).not.toContain('By page:')
    expect(text).not.toContain('failed')
  })

  it('one message is singular', () => {
    expect(reportEmail({ ...base, sent: 1, replies: 1 }).subject).toBe('Daily report 22 Dec: 1 message sent, 1 reply')
  })
})

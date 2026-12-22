import { prisma } from '@/lib/db'
import { env } from '@/lib/env'
import { log, describeError } from '@/lib/logger'
import { DELIVERED_STATUSES } from '@/lib/constants'
import { istDateKey, istDayMonth, istDayStart } from '@/lib/time'
import { sendMail } from '@/notify/smtp'
import { buildReplyRates, ratesText } from '@/notify/replyRates'
import { KIND_LABEL, REPLY_KINDS, sortReplies, type ReplyKind } from '@/notify/replySort'
import { emailConfigured, sendTemplate, smtpConfig, templateParam, whatsappConfigured } from '@/notify/replyAlerts'

/**
 * THE DAILY REPORT (22 Dec 2026, Sudhanshu: "generate everyday report of how many message sent
 * and how many replied").
 *
 * Sent at 23:05 IST — after the 06:00–23:00 sending window closes, so the day's figure is final —
 * by email to EMAIL_ALERT_TO, and by WhatsApp to WHATSAPP_ALERT_TO when a second approved template
 * (WHATSAPP_REPORT_TEMPLATE) exists. `Setting.dailyReportSentFor` holds the last IST day reported,
 * so a restart never sends one day twice.
 *
 * "Replies" are replies the reply check FOUND that day (`repliedAt`), which is when anyone could
 * have known about them — the email says so. Our own text echoed back is not a reply, the same
 * rule the per-reply alerts use.
 */

export const DAILY_REPORT_CURSOR_KEY = 'dailyReportSentFor'
export const DAILY_REPORT_CRON = '5 23 * * *'

export interface ReplyLine {
  target: string
  targetName: string | null
  page: string
  text: string | null
  link: string | null
  kind?: ReplyKind | null
}

export interface DailyReport {
  day: string
  label: string
  sent: number
  replies: number
  perPage: { page: string; sent: number; replies: number }[]
  replyLines: ReplyLine[]
  waitingNow: number
  failedToday: number
}

const DAY_MS = 24 * 60 * 60 * 1000

export async function buildDailyReport(at: Date = new Date()): Promise<DailyReport> {
  const from = istDayStart(at)
  const to = new Date(from.getTime() + DAY_MS)

  const sentRows = await prisma.outreachAttempt.findMany({
    where: { status: { in: [...DELIVERED_STATUSES] }, sentAt: { gte: from, lt: to } },
    select: { pair: { select: { sender: { select: { handle: true } } } } },
  })

  const replyRows = await prisma.outreachAttempt.findMany({
    where: { repliedAt: { gte: from, lt: to } },
    orderBy: { repliedAt: 'asc' },
    select: {
      id: true,
      pairId: true,
      replyText: true,
      threadUrl: true,
      pair: { select: { sender: { select: { handle: true } }, target: { select: { handle: true, displayName: true } } } },
    },
  })
  const ours = replyRows.length
    ? await prisma.outreachAttempt.findMany({
        where: { pairId: { in: [...new Set(replyRows.map((r) => r.pairId))] } },
        select: { pairId: true, renderedBody: true },
      })
    : []
  const oursByPair = new Map<string, Set<string>>()
  for (const o of ours) {
    const set = oursByPair.get(o.pairId) ?? new Set<string>()
    set.add(o.renderedBody.trim())
    oursByPair.set(o.pairId, set)
  }
  const kinds = await sortReplies(replyRows.map((r) => ({ attemptId: r.id, from: r.pair.target.handle, text: r.replyText })))
  const seen = new Set<string>()
  const replyLines: ReplyLine[] = []
  for (const r of replyRows) {
    const text = r.replyText?.trim() ?? ''
    const key = `${r.pairId}|${text}`
    if (seen.has(key)) continue
    if (text !== '' && oursByPair.get(r.pairId)?.has(text)) continue
    seen.add(key)
    replyLines.push({
      target: r.pair.target.handle,
      targetName: r.pair.target.displayName,
      page: r.pair.sender.handle,
      text: r.replyText,
      link: r.threadUrl,
      kind: kinds.get(r.id) ?? null,
    })
  }
  /* Buyers first, autoresponders last; an unsorted one sits with "other". */
  const rank = (l: ReplyLine) => REPLY_KINDS.indexOf(l.kind ?? 'other')
  replyLines.sort((a, b) => rank(a) - rank(b))

  const pages = new Map<string, { sent: number; replies: number }>()
  for (const r of sentRows) {
    const p = pages.get(r.pair.sender.handle) ?? { sent: 0, replies: 0 }
    p.sent += 1
    pages.set(r.pair.sender.handle, p)
  }
  for (const r of replyLines) {
    const p = pages.get(r.page) ?? { sent: 0, replies: 0 }
    p.replies += 1
    pages.set(r.page, p)
  }

  const [waitingNow, failedToday] = await Promise.all([
    prisma.outreachAttempt.count({ where: { status: { in: ['READY', 'QUEUED'] } } }),
    prisma.outreachAttempt.count({ where: { status: 'FAILED', queuedAt: { gte: from, lt: to } } }),
  ])

  return {
    day: istDateKey(at),
    label: istDayMonth(at),
    sent: sentRows.length,
    replies: replyLines.length,
    perPage: [...pages.entries()]
      .map(([page, v]) => ({ page, ...v }))
      .sort((a, b) => b.sent - a.sent || a.page.localeCompare(b.page)),
    replyLines,
    waitingNow,
    failedToday,
  }
}

function countKinds(replies: readonly ReplyLine[]): string[] {
  return REPLY_KINDS.flatMap((k) => {
    const n = replies.filter((r) => r.kind === k).length
    const label = KIND_LABEL[k]
    return n > 0 && label ? [`  ${label.charAt(0)}${label.slice(1).toLowerCase()}: ${n}`] : []
  })
}

/** The email. PURE. */
export function reportEmail(r: DailyReport): { subject: string; text: string } {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  const lines: string[] = [
    `Daily report for ${r.label} (IST)`,
    '',
    `Messages sent:  ${r.sent}`,
    `Replies found:  ${r.replies}`,
    ...countKinds(r.replyLines),
    '',
  ]
  if (r.perPage.length > 0) {
    lines.push('By page:')
    for (const p of r.perPage) lines.push(`  @${p.page}: ${p.sent} sent, ${p.replies} ${p.replies === 1 ? 'reply' : 'replies'}`)
    lines.push('')
  }
  if (r.replyLines.length > 0) {
    lines.push('Who replied:')
    for (const x of r.replyLines) {
      const who = x.targetName && x.targetName.trim() !== '' && x.targetName.trim().toLowerCase() !== x.target.toLowerCase()
        ? `${x.targetName.trim()} (@${x.target})`
        : `@${x.target}`
      const said = x.text && x.text.trim() !== '' ? `"${templateParam(x.text, 200)}"` : '(no text — a photo, voice note or sticker)'
      const label = x.kind ? KIND_LABEL[x.kind] : null
      lines.push(`  ${label ? `[${label}] ` : ''}${who} to @${x.page}: ${said}`)
      lines.push(`    ${x.link ?? `https://www.instagram.com/${x.target}/`}`)
    }
    lines.push('')
  }
  lines.push(`Waiting to be sent now: ${r.waitingNow}`)
  if (r.failedToday > 0) lines.push(`Written today and not sent (failed): ${r.failedToday}`)
  lines.push('', 'Replies are counted on the day the agent found them.')
  return {
    subject: `Daily report ${r.label}: ${plural(r.sent, 'message')} sent, ${r.replies} ${r.replies === 1 ? 'reply' : 'replies'}`,
    text: lines.join('\n'),
  }
}

export interface ReportSendResult {
  email: 'sent' | 'off' | string
  whatsapp: 'sent' | 'off' | string
}

/** Send one report on every configured channel. Writes nothing. */
export async function sendDailyReport(r: DailyReport, weekly: string | null = null): Promise<ReportSendResult> {
  const result: ReportSendResult = { email: 'off', whatsapp: 'off' }
  if (emailConfigured()) {
    const { subject, text } = reportEmail(r)
    try {
      await sendMail(smtpConfig(), { to: env.EMAIL_ALERT_TO, subject, text: weekly ? `${text}\n\n\n${weekly}` : text })
      result.email = 'sent'
    } catch (err) {
      result.email = describeError(err)
    }
  }
  if (whatsappConfigured() && env.WHATSAPP_REPORT_TEMPLATE) {
    const params = [r.label, String(r.sent), String(r.replies)]
    const errors: string[] = []
    let any = false
    for (const to of env.WHATSAPP_ALERT_TO) {
      const res = await sendTemplate(to, params, env.WHATSAPP_REPORT_TEMPLATE)
      if (res.ok) any = true
      else errors.push(res.detail)
    }
    result.whatsapp = any ? 'sent' : errors[0] ?? 'refused'
  }
  return result
}

export function dailyReportConfigured(): boolean {
  return emailConfigured() || (whatsappConfigured() && env.WHATSAPP_REPORT_TEMPLATE !== null)
}

/** The scheduled pass: report today once. */
export async function dailyReportPass(now: Date = new Date()): Promise<void> {
  if (!dailyReportConfigured()) return
  const day = istDateKey(now)
  const row = await prisma.setting.findUnique({ where: { key: DAILY_REPORT_CURSOR_KEY } })
  if (row?.value === JSON.stringify(day)) return
  const report = await buildDailyReport(now)
  /* Sundays carry the reply rates too. They must never cost the report itself. */
  let weekly: string | null = null
  if (new Date(`${day}T12:00:00Z`).getUTCDay() === 0) {
    weekly = await buildReplyRates(30, now).then(ratesText).catch((err) => {
      log.warn('reply rates left out of the daily report', { error: describeError(err) })
      return null
    })
  }
  const res = await sendDailyReport(report, weekly)
  const ok = res.email === 'sent' || res.whatsapp === 'sent'
  if (ok) {
    await prisma.setting.upsert({
      where: { key: DAILY_REPORT_CURSOR_KEY },
      create: { key: DAILY_REPORT_CURSOR_KEY, value: JSON.stringify(day) },
      update: { value: JSON.stringify(day) },
    })
    log.info('daily report sent', { day, sent: report.sent, replies: report.replies, email: res.email, whatsapp: res.whatsapp })
  } else {
    log.error('daily report could not be sent', { day, email: res.email, whatsapp: res.whatsapp })
  }
}

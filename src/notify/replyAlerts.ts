import { createHmac } from 'node:crypto'
import { prisma } from '@/lib/db'
import { env } from '@/lib/env'
import { log, describeError } from '@/lib/logger'
import { sendMail } from '@/notify/smtp'
import { KIND_LABEL, sortReplies, type ReplyKind } from '@/notify/replySort'

/**
 * WHATSAPP ALERTS FOR INSTAGRAM REPLIES (10 Dec 2026, Sudhanshu: "get messages on whatsapp
 * whenever someone replies on instagram").
 *
 * Runs on the SERVER every 2 minutes. Reads replies the reply sweep has RECORDED since the last
 * alert (`OutreachAttempt.repliedAt`) and sends one WhatsApp message per reply through Meta's
 * official WhatsApp Cloud API, from the business's own WhatsApp Business number.
 *
 * Only a RECIPIENT'S words alert: a reply text that is byte-identical to something we sent
 * that pair is dropped (our own template echoed back is not a reply).
 *
 * WHY A TEMPLATE. WhatsApp lets a business send free text only within 24 hours of the person
 * messaging the business; an alert is business-initiated, so it must use a pre-approved
 * template. Ours has four slots: who replied, to which page, what they said, the link.
 * See docs/WHATSAPP.md for the exact template to create.
 *
 * The cursor (`Setting.replyAlertCursor`) moves only past alerts that were ACCEPTED by Meta, so
 * a failed send is retried on the next pass rather than lost. On the FIRST run it starts at
 * "now": switching alerts on must not flood a phone with every reply ever recorded.
 *
 * DORMANT unless WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_ALERT_TO are all set.
 *
 * EMAIL TOO (22 Dec 2026): the same alert goes by email when SMTP_* and EMAIL_ALERT_TO are set
 * (src/notify/smtp.ts). Either channel alone is enough to run the pass; an alert counts as sent
 * when at least one channel accepted it, and a channel that refused is logged by name.
 */

export const REPLY_ALERT_CURSOR_KEY = 'replyAlertCursor'
export const ALERT_INTERVAL_MINUTES = 2
const MAX_PER_PASS = 10
const REQUEST_TIMEOUT_MS = 15_000
/** After Meta refuses, wait this long before asking again — a misconfigured template must not
    produce an error line every two minutes forever. */
const FAILURE_BACKOFF_MS = 15 * 60_000

let lastFailureAt = 0

export function whatsappConfigured(): boolean {
  return env.WHATSAPP_TOKEN !== null && env.WHATSAPP_PHONE_NUMBER_ID !== null && env.WHATSAPP_ALERT_TO.length > 0
}

export function emailConfigured(): boolean {
  return env.SMTP_HOST !== null && env.SMTP_USER !== null && env.SMTP_PASS !== null && env.EMAIL_ALERT_TO.length > 0
}

/** Any alert channel at all — what decides whether the pass is scheduled. */
export function alertsConfigured(): boolean {
  return whatsappConfigured() || emailConfigured()
}

/** The email's subject and body. PURE. */
export function alertEmail(r: ReplyForAlert, at: Date | null = null): { subject: string; text: string } {
  const [who, page, said, link] = alertParams(r)
  const when = at
    ? `${at.toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false })} IST`
    : null
  const label = r.kind ? KIND_LABEL[r.kind] : null
  const text = [
    `New reply on Instagram.`,
    label ? `Looks like: ${label}` : null,
    '',
    `From:    ${who}`,
    `To page: ${page}`,
    when ? `When:    ${when}` : null,
    '',
    'They wrote:',
    r.replyText && r.replyText.trim() !== '' ? r.replyText.trim() : said,
    '',
    `Open the conversation: ${link}`,
    `Reply from Instagram, signed in as ${page}.`,
  ]
    .filter((l): l is string => l !== null)
    .join('\n')
  return { subject: `${label ? `[${label}] ` : ''}Instagram reply: ${who} → ${page}`, text }
}

export function smtpConfig() {
  return { host: env.SMTP_HOST!, port: env.SMTP_PORT, user: env.SMTP_USER!, pass: env.SMTP_PASS!, from: env.EMAIL_ALERT_FROM ?? env.SMTP_USER! }
}

async function sendEmailAlert(r: ReplyForAlert, at: Date | null): Promise<{ ok: true } | { ok: false; detail: string }> {
  const { subject, text } = alertEmail(r, at)
  try {
    await sendMail(
      { host: env.SMTP_HOST!, port: env.SMTP_PORT, user: env.SMTP_USER!, pass: env.SMTP_PASS!, from: env.EMAIL_ALERT_FROM ?? env.SMTP_USER! },
      { to: env.EMAIL_ALERT_TO, subject, text },
    )
    return { ok: true }
  } catch (err) {
    return { ok: false, detail: describeError(err) }
  }
}

/**
 * A template parameter may not contain newlines or tabs, nor more than four spaces in a row,
 * and is length-bounded. PURE.
 */
export function templateParam(text: string, max = 700): string {
  const flat = text.replace(/[\r\n\t]+/g, ' ').replace(/ {4,}/g, '   ').trim()
  if (flat === '') return '-'
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat
}

export interface ReplyForAlert {
  targetHandle: string
  targetName: string | null
  senderHandle: string
  replyText: string | null
  threadUrl: string | null
  /** What the reply looks like (replySort.ts); absent when it could not be sorted. */
  kind?: ReplyKind | null
}

/** The four template values, in order. PURE. */
export function alertParams(r: ReplyForAlert): [string, string, string, string] {
  const name = r.targetName && r.targetName.trim() !== '' && r.targetName.trim().toLowerCase() !== r.targetHandle.toLowerCase()
    ? `${r.targetName.trim()} (@${r.targetHandle})`
    : `@${r.targetHandle}`
  const said = r.replyText && r.replyText.trim() !== '' ? r.replyText : '(no text — a photo, voice note or sticker)'
  const label = r.kind ? KIND_LABEL[r.kind] : null
  const link = r.threadUrl ?? `https://www.instagram.com/${r.targetHandle}/`
  return [templateParam(name, 120), templateParam(`@${r.senderHandle}`, 60), templateParam(label ? `[${label}] ${said}` : said), templateParam(link, 300)]
}

export async function sendTemplate(
  to: string,
  params: string[],
  template: string = env.WHATSAPP_TEMPLATE,
): Promise<{ ok: true } | { ok: false; detail: string }> {
  /* An app with "Require app secret" on refuses a server call without this proof
     ("API calls from the server require an appsecret_proof argument" — measured 17 Dec). */
  const proof = env.WHATSAPP_APP_SECRET
    ? `?appsecret_proof=${createHmac('sha256', env.WHATSAPP_APP_SECRET).update(env.WHATSAPP_TOKEN ?? '').digest('hex')}`
    : ''
  const url = `https://graph.facebook.com/${env.META_GRAPH_VERSION}/${env.WHATSAPP_PHONE_NUMBER_ID}/messages${proof}`
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to,
        type: 'template',
        template: {
          name: template,
          language: { code: env.WHATSAPP_TEMPLATE_LANG },
          components: [{ type: 'body', parameters: params.map((text) => ({ type: 'text', text })) }],
        },
      }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    if (res.ok) return { ok: true }
    // Meta's error message only — never the request, which carries the token.
    const body = (await res.json().catch(() => null)) as { error?: { message?: string; code?: number } } | null
    return { ok: false, detail: `HTTP ${res.status}${body?.error ? ` — ${body.error.message ?? ''} (code ${body.error.code ?? '?'})` : ''}` }
  } catch (err) {
    return { ok: false, detail: describeError(err) }
  }
}

/** Send WhatsApp to every number. Accepted when at least one number accepted it. */
export async function sendWhatsAppAlert(r: ReplyForAlert): Promise<{ ok: true } | { ok: false; detail: string }> {
  const params = alertParams(r)
  let anyOk = false
  let lastErr = ''
  for (const to of env.WHATSAPP_ALERT_TO) {
    const res = await sendTemplate(to, params)
    if (res.ok) anyOk = true
    else lastErr = res.detail
  }
  return anyOk ? { ok: true } : { ok: false, detail: lastErr }
}

/**
 * Send one alert on every configured channel. Accepted when at least one channel accepted it —
 * a channel that refused is logged by name rather than holding the other one back.
 */
export async function sendReplyAlert(r: ReplyForAlert, at: Date | null = null): Promise<{ ok: true } | { ok: false; detail: string }> {
  const results: { channel: string; res: { ok: true } | { ok: false; detail: string } }[] = []
  if (whatsappConfigured()) results.push({ channel: 'whatsapp', res: await sendWhatsAppAlert(r) })
  if (emailConfigured()) results.push({ channel: 'email', res: await sendEmailAlert(r, at) })
  const failed = results.filter((x) => !x.res.ok)
  const detail = failed.map((x) => `${x.channel}: ${(x.res as { detail: string }).detail}`).join('; ')
  if (results.length > failed.length) {
    if (failed.length > 0) log.warn('reply alert sent on one channel, refused on another', { target: r.targetHandle, detail })
    return { ok: true }
  }
  return { ok: false, detail: detail || 'no alert channel configured' }
}

export interface ReplyAlertPassResult {
  ran: boolean
  sent: number
  reason?: string
}

export async function replyAlertPass(now = new Date()): Promise<ReplyAlertPassResult> {
  if (!alertsConfigured()) return { ran: false, sent: 0, reason: 'not configured' }
  if (Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) return { ran: false, sent: 0, reason: 'backing off after a refusal' }

  const row = await prisma.setting.findUnique({ where: { key: REPLY_ALERT_CURSOR_KEY } })
  if (!row) {
    await prisma.setting.create({ data: { key: REPLY_ALERT_CURSOR_KEY, value: JSON.stringify({ at: now.toISOString() }) } })
    log.info('reply alerts are on — alerting on replies recorded from now', { whatsapp: env.WHATSAPP_ALERT_TO.length, email: env.EMAIL_ALERT_TO.length })
    return { ran: true, sent: 0, reason: 'started' }
  }
  let cursor: Date
  try {
    cursor = new Date((JSON.parse(row.value) as { at: string }).at)
    if (Number.isNaN(cursor.getTime())) throw new Error('bad date')
  } catch {
    cursor = now
  }

  const replies = await prisma.outreachAttempt.findMany({
    where: { repliedAt: { gt: cursor } },
    orderBy: { repliedAt: 'asc' },
    take: MAX_PER_PASS,
    select: {
      id: true,
      pairId: true,
      repliedAt: true,
      replyText: true,
      threadUrl: true,
      pair: { select: { sender: { select: { handle: true } }, target: { select: { handle: true, displayName: true } } } },
    },
  })
  if (replies.length === 0) return { ran: true, sent: 0 }

  const ours = await prisma.outreachAttempt.findMany({
    where: { pairId: { in: [...new Set(replies.map((r) => r.pairId))] } },
    select: { pairId: true, renderedBody: true },
  })
  const oursByPair = new Map<string, Set<string>>()
  for (const o of ours) {
    const set = oursByPair.get(o.pairId) ?? new Set<string>()
    set.add(o.renderedBody.trim())
    oursByPair.set(o.pairId, set)
  }

  const kinds = await sortReplies(replies.map((r) => ({ attemptId: r.id, from: r.pair.target.handle, text: r.replyText })))

  let sent = 0
  const seen = new Set<string>()
  for (const r of replies) {
    const text = r.replyText?.trim() ?? ''
    const key = `${r.pairId}|${text}`
    const isOurs = text !== '' && (oursByPair.get(r.pairId)?.has(text) ?? false)
    if (!isOurs && !seen.has(key)) {
      const res = await sendReplyAlert({
        targetHandle: r.pair.target.handle,
        targetName: r.pair.target.displayName,
        senderHandle: r.pair.sender.handle,
        replyText: r.replyText,
        threadUrl: r.threadUrl,
        kind: kinds.get(r.id) ?? null,
      }, r.repliedAt)
      if (!res.ok) {
        lastFailureAt = Date.now()
        log.error('reply alert refused — will retry later', { target: r.pair.target.handle, detail: res.detail })
        return { ran: true, sent, reason: res.detail }
      }
      seen.add(key)
      sent += 1
      log.info('reply alert sent', { sender: r.pair.sender.handle, target: r.pair.target.handle })
    }
    await prisma.setting.update({
      where: { key: REPLY_ALERT_CURSOR_KEY },
      data: { value: JSON.stringify({ at: r.repliedAt!.toISOString() }) },
    })
  }
  return { ran: true, sent }
}

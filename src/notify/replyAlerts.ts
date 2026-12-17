import { createHmac } from 'node:crypto'
import { prisma } from '@/lib/db'
import { env } from '@/lib/env'
import { log, describeError } from '@/lib/logger'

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
}

/** The four template values, in order. PURE. */
export function alertParams(r: ReplyForAlert): [string, string, string, string] {
  const name = r.targetName && r.targetName.trim() !== '' && r.targetName.trim().toLowerCase() !== r.targetHandle.toLowerCase()
    ? `${r.targetName.trim()} (@${r.targetHandle})`
    : `@${r.targetHandle}`
  const said = r.replyText && r.replyText.trim() !== '' ? r.replyText : '(no text — a photo, voice note or sticker)'
  const link = r.threadUrl ?? `https://www.instagram.com/${r.targetHandle}/`
  return [templateParam(name, 120), templateParam(`@${r.senderHandle}`, 60), templateParam(said), templateParam(link, 300)]
}

async function sendTemplate(to: string, params: string[]): Promise<{ ok: true } | { ok: false; detail: string }> {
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
          name: env.WHATSAPP_TEMPLATE,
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

/** Send one alert to every recipient. Accepted when at least one recipient accepted it. */
export async function sendReplyAlert(r: ReplyForAlert): Promise<{ ok: true } | { ok: false; detail: string }> {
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

export interface ReplyAlertPassResult {
  ran: boolean
  sent: number
  reason?: string
}

export async function replyAlertPass(now = new Date()): Promise<ReplyAlertPassResult> {
  if (!whatsappConfigured()) return { ran: false, sent: 0, reason: 'not configured' }
  if (Date.now() - lastFailureAt < FAILURE_BACKOFF_MS) return { ran: false, sent: 0, reason: 'backing off after a refusal' }

  const row = await prisma.setting.findUnique({ where: { key: REPLY_ALERT_CURSOR_KEY } })
  if (!row) {
    await prisma.setting.create({ data: { key: REPLY_ALERT_CURSOR_KEY, value: JSON.stringify({ at: now.toISOString() }) } })
    log.info('WhatsApp reply alerts are on — alerting on replies recorded from now', { recipients: env.WHATSAPP_ALERT_TO.length })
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
      })
      if (!res.ok) {
        lastFailureAt = Date.now()
        log.error('WhatsApp reply alert refused — will retry later', { target: r.pair.target.handle, detail: res.detail })
        return { ran: true, sent, reason: res.detail }
      }
      seen.add(key)
      sent += 1
      log.info('WhatsApp reply alert sent', { sender: r.pair.sender.handle, target: r.pair.target.handle })
    }
    await prisma.setting.update({
      where: { key: REPLY_ALERT_CURSOR_KEY },
      data: { value: JSON.stringify({ at: r.repliedAt!.toISOString() }) },
    })
  }
  return { ran: true, sent }
}

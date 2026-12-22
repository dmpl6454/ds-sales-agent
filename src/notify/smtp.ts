import net from 'node:net'
import tls from 'node:tls'
import { randomBytes } from 'node:crypto'

/**
 * A MINIMAL SMTP CLIENT (22 Dec 2026, for reply alerts by email).
 *
 * Written here rather than added as a package because `deploy-worker-on-box.sh` refuses a
 * lockfile change — a new dependency would mean the box cannot be updated without a Mac.
 *
 * Supports exactly what a mail provider needs for one plain-text message:
 *   - port 465: TLS from the first byte ("implicit TLS", Gmail / Google Workspace, Zoho);
 *   - any other port: plain connect, then STARTTLS, which is REQUIRED — a password is never sent
 *     over an unencrypted connection, except to localhost (used by the tests only);
 *   - AUTH LOGIN, one sender, several recipients.
 *
 * The body is sent base64-encoded, so no line can start with "." and dot-stuffing is not needed,
 * and any language or emoji in a reply survives. Header values are encoded or validated so a
 * reply's text can never inject a header.
 */

export interface SmtpConfig {
  host: string
  port: number
  user: string
  pass: string
  from: string
}

export interface MailMessage {
  to: string[]
  subject: string
  text: string
}

const TIMEOUT_MS = 20_000
const ADDRESS = /^[^\s<>@,;"]+@[^\s<>@,;"]+\.[^\s<>@,;"]+$/

/** "=?UTF-8?B?…?=" — any subject, safely. PURE. */
export function encodeHeader(value: string): string {
  const flat = value.replace(/[\r\n]+/g, ' ').trim()
  return /^[\x20-\x7e]*$/.test(flat) ? flat : `=?UTF-8?B?${Buffer.from(flat, 'utf8').toString('base64')}?=`
}

/** The whole message as sent after DATA, ending with the terminating dot. PURE. */
export function buildMessage(from: string, msg: MailMessage, now = new Date(), id = randomBytes(12).toString('hex')): string {
  for (const a of [from, ...msg.to]) if (!ADDRESS.test(a)) throw new Error(`not an email address: ${a}`)
  const domain = from.split('@')[1]
  const body = (Buffer.from(msg.text.replace(/\r?\n/g, '\r\n'), 'utf8').toString('base64').match(/.{1,76}/g) ?? ['']).join('\r\n')
  return [
    `From: ${from}`,
    `To: ${msg.to.join(', ')}`,
    `Subject: ${encodeHeader(msg.subject)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <${id}@${domain}>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    body,
    '.',
    '',
  ].join('\r\n')
}

/** Reads SMTP replies: a reply is complete at the line whose code is followed by a space. */
class Conversation {
  private buf = ''
  private waiting: ((reply: { code: number; text: string }) => void) | null = null
  private failure: Error | null = null
  private failed: ((err: Error) => void) | null = null

  constructor(public socket: net.Socket) {
    this.attach(socket)
  }

  attach(socket: net.Socket): void {
    this.socket = socket
    socket.setEncoding('utf8')
    socket.on('data', (chunk: string) => {
      this.buf += chunk
      this.flush()
    })
    socket.on('error', (err) => this.fail(err))
    socket.on('close', () => this.fail(new Error('the mail server closed the connection')))
  }

  private fail(err: Error): void {
    if (!this.failure) this.failure = err
    if (this.failed) {
      const f = this.failed
      this.waiting = null
      this.failed = null
      f(err)
    }
  }

  private flush(): void {
    if (!this.waiting) return
    const lines = this.buf.split('\r\n')
    for (let i = 0; i < lines.length - 1; i += 1) {
      const m = /^(\d{3})([ -])(.*)$/.exec(lines[i] ?? "")
      if (m && m[2] === ' ') {
        const text = lines.slice(0, i + 1).map((l) => l.slice(4)).join('\n')
        this.buf = lines.slice(i + 1).join('\r\n')
        const w = this.waiting
        this.waiting = null
        this.failed = null
        w({ code: Number(m[1]), text })
        return
      }
    }
  }

  read(): Promise<{ code: number; text: string }> {
    return new Promise((resolve, reject) => {
      if (this.failure) return reject(this.failure)
      this.waiting = resolve
      this.failed = reject
      this.flush()
    })
  }

  /** Send a command and require one of the expected codes. `shown` replaces a secret in errors. */
  async cmd(line: string | null, expect: number[], shown?: string): Promise<{ code: number; text: string }> {
    if (line !== null) this.socket.write(`${line}\r\n`)
    const reply = await this.read()
    if (!expect.includes(reply.code)) {
      throw new Error(`mail server refused ${shown ?? (line ?? 'the connection').split(' ')[0]}: ${reply.code} ${reply.text.split('\n')[0]}`)
    }
    return reply
  }
}

function connect(cfg: SmtpConfig): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const sock =
      cfg.port === 465
        ? tls.connect({ host: cfg.host, port: cfg.port, servername: cfg.host }, () => resolve(sock))
        : net.connect({ host: cfg.host, port: cfg.port }, () => resolve(sock))
    sock.setTimeout(TIMEOUT_MS, () => sock.destroy(new Error(`no answer from ${cfg.host}:${cfg.port} in ${TIMEOUT_MS / 1000}s`)))
    sock.once('error', reject)
  })
}

export async function sendMail(cfg: SmtpConfig, msg: MailMessage): Promise<void> {
  const data = buildMessage(cfg.from, msg)
  const sock = await connect(cfg)
  const c = new Conversation(sock)
  try {
    await c.cmd(null, [220])
    let ehlo = await c.cmd('EHLO ds-sales-agent', [250])
    if (cfg.port !== 465) {
      const local = cfg.host === '127.0.0.1' || cfg.host === 'localhost'
      if (/\bSTARTTLS\b/i.test(ehlo.text)) {
        await c.cmd('STARTTLS', [220])
        const secure = await new Promise<tls.TLSSocket>((resolve, reject) => {
          sock.removeAllListeners('data')
          sock.removeAllListeners('close')
          sock.removeAllListeners('error')
          const s = tls.connect({ socket: sock, servername: cfg.host }, () => resolve(s))
          s.once('error', reject)
        })
        c.attach(secure)
        ehlo = await c.cmd('EHLO ds-sales-agent', [250])
      } else if (!local) {
        throw new Error(`${cfg.host}:${cfg.port} does not offer encryption — refusing to send the password; use port 465 or 587`)
      }
    }
    await c.cmd('AUTH LOGIN', [334])
    await c.cmd(Buffer.from(cfg.user).toString('base64'), [334], 'the username')
    await c.cmd(Buffer.from(cfg.pass).toString('base64'), [235], 'the password (check SMTP_USER / SMTP_PASS — Gmail needs an App Password)')
    await c.cmd(`MAIL FROM:<${cfg.from}>`, [250])
    for (const to of msg.to) await c.cmd(`RCPT TO:<${to}>`, [250, 251])
    await c.cmd('DATA', [354])
    c.socket.write(data)
    await c.cmd(null, [250], 'the message')
    c.socket.write('QUIT\r\n')
  } finally {
    setTimeout(() => c.socket.destroy(), 500).unref()
  }
}

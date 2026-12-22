import { describe, it, expect, afterEach } from 'vitest'
import net from 'node:net'
import { buildMessage, encodeHeader, sendMail } from '@/notify/smtp'
import { alertEmail } from '@/notify/replyAlerts'

describe('email reply alerts — the message', () => {
  it('names who replied, to which page, what they said, and the conversation', () => {
    const { subject, text } = alertEmail(
      { targetHandle: 'crocsindia', targetName: 'Crocs India', senderHandle: 'bollywoodchronicle', replyText: 'Please share\nyour rate card', threadUrl: 'https://www.instagram.com/direct/t/1/' },
      new Date('2026-12-22T06:30:00Z'),
    )
    expect(subject).toBe('Instagram reply: Crocs India (@crocsindia) → @bollywoodchronicle')
    expect(text).toContain('Please share\nyour rate card') // the email keeps their line breaks
    expect(text).toContain('https://www.instagram.com/direct/t/1/')
    expect(text).toMatch(/22 Dec.*12:00 IST/)
  })

  it('a reply cannot inject a header: the subject is flattened and encoded', () => {
    expect(encodeHeader('hi\r\nBcc: evil@x.com')).toBe('hi Bcc: evil@x.com')
    expect(encodeHeader('नमस्ते')).toMatch(/^=\?UTF-8\?B\?/)
    const msg = buildMessage('a@b.co', { to: ['c@d.co'], subject: 'x\r\nBcc: e@f.co', text: '.\nline' }, new Date(0), 'id')
    expect(msg.split('\r\n').filter((l) => l.startsWith('Bcc:'))).toEqual([])
    // base64 body: no body line can start with "." and end the DATA early
    const body = (msg.split('\r\n\r\n')[1] ?? '').split('\r\n').slice(0, -2)
    expect(body.every((l) => !l.startsWith('.'))).toBe(true)
    expect(msg.endsWith('\r\n.\r\n')).toBe(true)
  })

  it('refuses something that is not an address', () => {
    expect(() => buildMessage('a@b.co', { to: ['c@d.co>\r\nRCPT TO:<x@y.co'], subject: 's', text: 't' })).toThrow()
  })
})

describe('email reply alerts — a real SMTP conversation', () => {
  let server: net.Server | null = null
  const sockets = new Set<net.Socket>()
  afterEach(() => new Promise<void>((r) => { for (const s of sockets) s.destroy(); sockets.clear(); server ? server.close(() => r()) : r() }))

  function fakeServer(opts: { refuseAuth?: boolean } = {}): Promise<{ port: number; log: string[] }> {
    const log: string[] = []
    return new Promise((resolve) => {
      server = net.createServer((s) => {
        sockets.add(s)
        let buf = ''
        let inData = false
        let auth = 0
        s.write('220 fake ESMTP\r\n')
        s.on('data', (d) => {
          buf += d.toString()
          let i
          while ((i = buf.indexOf('\r\n')) >= 0) {
            const line = buf.slice(0, i)
            buf = buf.slice(i + 2)
            log.push(line)
            if (inData) {
              if (line === '.') { inData = false; s.write('250 queued\r\n') }
              continue
            }
            if (line.startsWith('EHLO')) s.write('250-fake\r\n250 AUTH LOGIN\r\n')
            else if (line === 'AUTH LOGIN') { auth = 1; s.write('334 VXNlcm5hbWU6\r\n') }
            else if (auth === 1) { auth = 2; s.write('334 UGFzc3dvcmQ6\r\n') }
            else if (auth === 2) { auth = 3; s.write(opts.refuseAuth ? '535 bad credentials\r\n' : '235 ok\r\n') }
            else if (line.startsWith('MAIL') || line.startsWith('RCPT')) s.write('250 ok\r\n')
            else if (line === 'DATA') { inData = true; s.write('354 go\r\n') }
            else if (line === 'QUIT') s.end('221 bye\r\n')
          }
        })
      })
      server.listen(0, '0.0.0.0', () => resolve({ port: (server!.address() as net.AddressInfo).port, log }))
    })
  }

  it('logs in, names each recipient, and sends the message', async () => {
    const { port, log } = await fakeServer()
    await sendMail({ host: '127.0.0.1', port, user: 'me@x.co', pass: 'secret', from: 'me@x.co' }, { to: ['a@x.co', 'b@x.co'], subject: 'hi', text: 'body' })
    expect(log).toContain('AUTH LOGIN')
    expect(log).toContain(Buffer.from('secret').toString('base64'))
    expect(log).toContain('RCPT TO:<a@x.co>')
    expect(log).toContain('RCPT TO:<b@x.co>')
    expect(log).toContain('Subject: hi')
  })

  it('a refused login is an error that says so and never echoes the password', async () => {
    const { port } = await fakeServer({ refuseAuth: true })
    const p = sendMail({ host: '127.0.0.1', port, user: 'me@x.co', pass: 'secret', from: 'me@x.co' }, { to: ['a@x.co'], subject: 'hi', text: 'b' })
    await expect(p).rejects.toThrow(/refused the password.*535/)
    await expect(p).rejects.not.toThrow(new RegExp(Buffer.from('secret').toString('base64')))
  })

  it('will not send a password unencrypted to a remote server without STARTTLS', async () => {
    // 127.0.0.2 reaches the same loopback server but is not "local" by name, so it stands in for
    // a remote server that offers no STARTTLS: refused before AUTH, so no password is ever written.
    const { port, log } = await fakeServer()
    const p = sendMail({ host: '127.0.0.2', port, user: 'u@x.co', pass: 'p', from: 'u@x.co' }, { to: ['a@x.co'], subject: 's', text: 't' })
    await expect(p).rejects.toThrow(/does not offer encryption/)
    expect(log).not.toContain('AUTH LOGIN')
  })
})

/**
 * `pnpm ig:email-test` — send ONE sample reply alert by email to every EMAIL_ALERT_TO address, so
 * the SMTP host, port, login and recipients can be checked before a real reply arrives. Touches no
 * data and moves no cursor. Run it on the server.
 */
import { env } from '@/lib/env'
import { alertEmail, emailConfigured } from '@/notify/replyAlerts'
import { sendMail } from '@/notify/smtp'

async function main(): Promise<void> {
  if (!emailConfigured()) {
    console.log('Email alerts are not configured: set SMTP_HOST, SMTP_USER, SMTP_PASS and EMAIL_ALERT_TO in .env')
    process.exit(1)
  }
  const from = env.EMAIL_ALERT_FROM ?? env.SMTP_USER!
  console.log(`sending a test alert from ${from} via ${env.SMTP_HOST}:${env.SMTP_PORT} to ${env.EMAIL_ALERT_TO.join(', ')}…`)
  const { subject, text } = alertEmail(
    {
      targetHandle: 'example_brand',
      targetName: 'Example Brand (TEST)',
      senderHandle: 'bollywoodchronicle',
      replyText: 'This is a test alert from the DS Sales Agent — no action needed.',
      threadUrl: 'https://www.instagram.com/direct/inbox/',
    },
    new Date(),
  )
  try {
    await sendMail({ host: env.SMTP_HOST!, port: env.SMTP_PORT, user: env.SMTP_USER!, pass: env.SMTP_PASS!, from }, { to: env.EMAIL_ALERT_TO, subject: `[TEST] ${subject}`, text })
    console.log('✓ accepted by the mail server — check the inbox (and spam, the first time)')
  } catch (err) {
    console.log(`✗ refused: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }
}

void main().then(() => process.exit(0))

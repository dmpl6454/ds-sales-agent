/**
 * `pnpm ig:whatsapp-test` — send ONE sample reply alert to every WHATSAPP_ALERT_TO number, so the
 * token, the phone-number id and the approved template can be checked before a real reply arrives.
 * Touches no data and moves no cursor. Run it on the server.
 */
import { env } from '@/lib/env'
import { sendWhatsAppAlert, whatsappConfigured } from '@/notify/replyAlerts'

async function main(): Promise<void> {
  if (!whatsappConfigured()) {
    console.log('WhatsApp alerts are not configured: set WHATSAPP_TOKEN, WHATSAPP_PHONE_NUMBER_ID and WHATSAPP_ALERT_TO in .env')
    process.exit(1)
  }
  console.log(`sending a test alert with template "${env.WHATSAPP_TEMPLATE}" (${env.WHATSAPP_TEMPLATE_LANG}) to ${env.WHATSAPP_ALERT_TO.length} number(s)…`)
  const res = await sendWhatsAppAlert({
    targetHandle: 'example_brand',
    targetName: 'Example Brand (TEST)',
    senderHandle: 'bollywoodchronicle',
    replyText: 'This is a test alert from the DS Sales Agent — no action needed.',
    threadUrl: 'https://www.instagram.com/direct/inbox/',
  })
  if (res.ok) console.log('✓ accepted by WhatsApp — check your phone')
  else {
    console.log(`✗ refused: ${res.detail}`)
    process.exit(1)
  }
}

void main().then(() => process.exit(0))

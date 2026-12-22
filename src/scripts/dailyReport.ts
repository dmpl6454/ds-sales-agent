/**
 * `pnpm ig:daily-report` — print today's report (sent and replied, per page). Sends nothing.
 *   --date 2026-12-21   report that IST day instead
 *   --send              also send it by email / WhatsApp, exactly as the 23:05 schedule does
 *                       (does not mark the day as reported, so the scheduled one still goes)
 */
import { buildDailyReport, reportEmail, sendDailyReport } from '@/notify/dailyReport'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const i = args.indexOf('--date')
  let at = new Date()
  if (i >= 0) {
    const v = args[i + 1] ?? ''
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v)) {
      console.log('--date must look like 2026-12-21')
      process.exit(1)
    }
    at = new Date(`${v}T12:00:00+05:30`)
  }
  const report = await buildDailyReport(at)
  const { subject, text } = reportEmail(report)
  console.log(subject)
  console.log('')
  console.log(text)
  if (args.includes('--send')) {
    const res = await sendDailyReport(report)
    console.log('')
    console.log(`email: ${res.email}`)
    console.log(`whatsapp: ${res.whatsapp}`)
  }
}

void main().then(() => process.exit(0))

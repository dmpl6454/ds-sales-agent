/**
 * `pnpm ig:reply-rates` — which messages get answered: by type of message, page, recipient and time
 * of day. Sends nothing. The first run sorts past replies with the model (a few cents), and stores it.
 *   --days 60   look back further than 30 days
 */
import { buildReplyRates, ratesText } from '@/notify/replyRates'

async function main(): Promise<void> {
  const i = process.argv.indexOf('--days')
  const days = i < 0 ? 30 : Number(process.argv[i + 1])
  if (!Number.isInteger(days) || days < 3 || days > 365) throw new Error('--days must be a whole number from 3 to 365')
  if (!process.env.DEEPSEEK_API_KEY) console.log('No DEEPSEEK_API_KEY on this machine, so new replies are not sorted.\n')
  console.log(ratesText(await buildReplyRates(days)))
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })

/**
 * `pnpm ig:find-names` — run on the server. Finds the Instagram accounts of companies that paid posts
 * name only in words (nameSearch.ts), and prints them. It adds and contacts nobody: the Mac still has
 * to see a blue tick. Answers are stored, so nothing is asked twice.
 *   --calls N   official requests to spend, 1 to 80 (default 60)
 */
import { prisma } from '@/lib/db'
import { nameSearchPass, foundAccounts } from '@/detection/nameSearch'

async function main(): Promise<void> {
  const i = process.argv.indexOf('--calls')
  const calls = i < 0 ? 60 : Number(process.argv[i + 1])
  if (!Number.isInteger(calls) || calls < 1 || calls > 80) throw new Error('--calls must be a whole number from 1 to 80')
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('No DEEPSEEK_API_KEY on this machine — run this on the server')
  const s = await nameSearchPass({ posts: 60, calls })
  console.log(`\nPaid posts in 7 days: ${s.posts}, of which ${s.nameNobody} name no account`)
  console.log(`Read now: ${s.postsRead} (${s.postsWaiting} left) · names searched now: ${s.namesSearched} (${s.namesWaiting} left) · already ours: ${s.alreadyOurs}`)
  if (s.stopped) console.log(`Stopped at: ${s.stopped}`)
  const all = [...new Map((await foundAccounts()).found.map((f) => [f.handle, f])).values()]
  const handles = all.map((f) => f.handle)
  const added = new Set((await prisma.targetAccount.findMany({ where: { handle: { in: handles } }, select: { handle: true } })).map((t) => t.handle))
  const noTick = new Set((await prisma.brandLookup.findMany({ where: { handle: { in: handles }, isVerified: false }, select: { handle: true } })).map((t) => t.handle))
  const found = all.filter((f) => !added.has(f.handle) && !noTick.has(f.handle))
  console.log(`\nFound in the last 14 days: ${all.length} · on our list: ${added.size} · no blue tick: ${noTick.size}`)
  console.log(`BLUE TICK NOT CHECKED YET (${found.length}${found.length > 60 ? ', newest 60 shown' : ''}):`)
  for (const f of found.slice(0, 60)) console.log(`  ${f.name} → @${f.handle} (${f.accountName ?? '—'}, ${(f.followers ?? 0).toLocaleString('en-IN')} followers)`)
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })

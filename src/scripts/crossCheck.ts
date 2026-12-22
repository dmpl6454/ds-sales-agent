/**
 * `pnpm ig:cross-check` — which companies and people the agent will NOT write to, because the paid
 * post they appear on is not theirs (recipientCheck.ts). Sends nothing. Answers are stored, so
 * the planner does not ask again; a full first run is a few cents.
 *
 *   --all              also list everyone it WILL write to
 *   --allow <handle>   write to this one whatever the check says
 */
import { prisma } from '@/lib/db'
import { DELIVERED_STATUSES } from '@/lib/constants'
import { allowRecipient, checkRecipient, type RecipientCheck } from '@/outreach/recipientCheck'

const AT_ONCE = 8

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  const i = args.indexOf('--allow')
  if (i >= 0) {
    const handle = (args[i + 1] ?? '').trim().replace(/^@/, '').toLowerCase()
    const target = await prisma.targetAccount.findUnique({ where: { handle }, select: { role: true } })
    if (target?.role !== 'PROSPECT') throw new Error(`"${handle}" is not a company or person we message`)
    await allowRecipient(handle, `cli:${process.env.OPERATOR_NAME ?? 'operator'}`)
    console.log(`@${handle} may be written to now. Every other rule still applies.`)
    return
  }
  if (!process.env.DEEPSEEK_API_KEY) throw new Error('No DEEPSEEK_API_KEY on this machine — run this on the server')

  const targets = await prisma.targetAccount.findMany({
    where: { role: 'PROSPECT', optedOut: false, isVerified: true, attempts: { none: { status: { in: [...DELIVERED_STATUSES] } } } },
    orderBy: { createdAt: 'desc' },
  })
  const written = await prisma.targetAccount.findMany({
    where: {
      role: 'PROSPECT', optedOut: false, isVerified: true,
      attempts: { some: { status: { in: [...DELIVERED_STATUSES] } } },
    },
    orderBy: { createdAt: 'desc' },
    take: 200,
  })
  const everyone = [...targets, ...written]
  console.log(`Checking ${targets.length} never written to, and the ${written.length} newest already written to…\n`)
  const budget = { calls: Number.POSITIVE_INFINITY }
  const results: { handle: string; name: string; check: RecipientCheck }[] = []
  for (let n = 0; n < everyone.length; n += AT_ONCE) {
    results.push(
      ...(await Promise.all(
        everyone.slice(n, n + AT_ONCE).map(async (t) => ({ handle: t.handle, name: t.displayName, check: await checkRecipient(t, budget) })),
      )),
    )
  }
  const of = (state: RecipientCheck['state']) => results.filter((r) => r.check.state === state)
  if (args.includes('--all')) {
    console.log('WILL BE WRITTEN TO')
    for (const r of of('ok')) console.log(`  @${r.handle} (${r.name})`)
    console.log('')
  }
  console.log('WILL NOT BE WRITTEN TO')
  for (const r of of('held')) console.log(`  @${r.handle} (${r.name}): ${r.check.detail}`)
  console.log(
    `\n${of('ok').length} will be written to · ${of('held').length} will not · ${of('unchecked').length} not answered yet\n` +
      'Wrong about one? pnpm ig:cross-check --allow <handle>',
  )
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })

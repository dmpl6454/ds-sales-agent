/**
 * `pnpm ig:cross-check` — which companies and people the agent will NOT write to, because the paid
 * post they appear on is not theirs (recipientCheck.ts). Sends nothing. Answers are stored, so
 * the planner does not ask again; a full first run is a few cents.
 *
 *   --all              also list everyone it WILL write to
 *   --allow <handle>   write to this one whatever the check says
 *   --not-a-politician <handle>   correct the politician check for this one
 */
import { prisma } from '@/lib/db'
import { DELIVERED_STATUSES } from '@/lib/constants'
import { allowRecipient, checkRecipient, notAPolitician, type RecipientCheck } from '@/outreach/recipientCheck'

const AT_ONCE = 8

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  for (const flag of ['--allow', '--not-a-politician'] as const) {
    const i = args.indexOf(flag)
    if (i < 0) continue
    const handle = (args[i + 1] ?? '').trim().replace(/^@/, '').toLowerCase()
    const target = await prisma.targetAccount.findUnique({ where: { handle }, select: { role: true } })
    if (target?.role !== 'PROSPECT') throw new Error(`"${handle}" is not a company or person we message`)
    const actor = `cli:${process.env.OPERATOR_NAME ?? 'operator'}`
    if (flag === '--allow') {
      await allowRecipient(handle, actor)
      console.log(`@${handle} is allowed whatever their posts say. Every other rule, politicians included, still applies.`)
    } else {
      await notAPolitician(handle, actor)
      console.log(`@${handle} is recorded as not a politician. Every other rule still applies.`)
    }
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
  const politicians = of('held').filter((r) => r.check.politician)
  console.log(`POLITICIANS AND GOVERNMENT, NEVER WRITTEN TO (${politicians.length})`)
  for (const r of politicians) console.log(`  @${r.handle} (${r.name}): ${r.check.detail}`)
  if (politicians.length > 0) {
    console.log(`To stop hand-sent messages to them as well: pnpm ig:retire-target ${politicians.map((r) => r.handle).join(' ')} --reason "politician" --run`)
  }
  console.log('\nWILL NOT BE WRITTEN TO')
  for (const r of of('held').filter((x) => !x.check.politician)) console.log(`  @${r.handle} (${r.name}): ${r.check.detail}`)
  console.log(
    `\n${of('ok').length} will be written to · ${of('held').length} will not · ${of('unchecked').length} not answered yet\n` +
      'Wrong about one? pnpm ig:cross-check --allow <handle>, or --not-a-politician <handle>',
  )
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : err)
    process.exit(1)
  })

/** `pnpm ig:wording` — READ-ONLY. Which wording today's and the waiting messages carry. */
import { prisma } from '@/lib/db'
import { DELIVERED_STATUSES } from '@/lib/constants'
import { getSettings } from '@/lib/settings'
import { istDayStart } from '@/lib/time'
import { SINGLE_TEMPLATE_MIDDLE, defaultFleetBody, isStandardMessageBody } from '@/outreach/fleetTemplate'
import { AGENCY } from '@/outreach/introTokens'

async function main(): Promise<void> {
  const settings = await getSettings()
  const [on] = settings.introTemplates.keys()
  console.log(`Personalised wording: ${on ? `ON for ${[...settings.introTemplates.keys()].join(', ')}` : 'OFF'}\n`)
  const plain = new Set([SINGLE_TEMPLATE_MIDDLE, defaultFleetBody(settings)].map((b) => b.trim()))
  const marketing = new Set([...settings.fleetTemplateBodies.values()].map((b) => b.trim()))
  const kind = (r: { renderedBody: string; touchNumber: number }): string => {
    const b = r.renderedBody.trim()
    if (isStandardMessageBody(b, settings) && !plain.has(b) && !marketing.has(b)) return 'NEW personalised first message'
    if (plain.has(b)) return 'OLD first message'
    if (marketing.has(b)) return 'OLD marketing first message'
    return b.includes(AGENCY) ? 'NEW follow-up' : 'OLD follow-up, or another wording'
  }
  const select = { renderedBody: true, touchNumber: true, sender: { select: { handle: true } }, target: { select: { handle: true } } } as const
  const [sent, waiting] = await Promise.all([
    prisma.outreachAttempt.findMany({ where: { status: { in: [...DELIVERED_STATUSES] }, sentAt: { gte: istDayStart(new Date()) } }, select, orderBy: { sentAt: 'desc' } }),
    prisma.outreachAttempt.findMany({ where: { status: { in: ['READY', 'QUEUED'] } }, select, orderBy: { queuedAt: 'desc' } }),
  ])
  for (const [title, rows] of [['SENT TODAY', sent], ['WAITING', waiting]] as const) {
    console.log(`${title}: ${rows.length}`)
    const groups = new Map<string, (typeof rows)[number][]>()
    for (const r of rows) groups.set(kind(r), [...(groups.get(kind(r)) ?? []), r])
    for (const [name, g] of groups) {
      console.log(`  ${g.length}  ${name}`)
      console.log(`      e.g. @${g[0]!.sender.handle} → @${g[0]!.target.handle}: ${g[0]!.renderedBody.replace(/\s+/g, ' ').slice(0, 200)}`)
    }
    console.log()
  }
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })

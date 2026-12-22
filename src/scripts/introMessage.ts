/**
 * `pnpm ig:intro-message` — preview personalised FIRST messages against real recipients.
 * Changes nothing unless --run or --off is given, and never sends anything.
 * Reads their posts with the model: the examples, and whether each recipient is part of what a
 * post promotes (stored, so the planner does not ask again). A few cents at most.
 *
 *   --fleet marketing    that fleet instead of bollywood
 *   --page <handle>      wording for one of our pages only (others keep the fleet's)
 *   --text "Hi {{name}},{{opening}} We're …"
 *                        your own wording; without it, the fleet's current message with a
 *                        personal opening and the size of our network
 *   --run                switch this wording on for new drafts
 *   --off                go back to the plain message
 */
import { prisma } from '@/lib/db'
import { getSettings, setSetting } from '@/lib/settings'
import { composeIntroduction } from '@/outreach/compose'
import { DEFAULT_CATEGORY_SLUG, categoriesFor } from '@/outreach/senderCategories'
import { readCategoryMemberships } from '@/outreach/categories'
import { routeFleets, templateForSettings } from '@/outreach/fleetTemplate'
import { checkIntroTemplate, introTemplateFor, introTemplateKey, personalise } from '@/outreach/introTokens'
import { DELIVERED_STATUSES } from '@/lib/constants'
import { checkRecipient } from '@/outreach/recipientCheck'

const ACTOR = `cli:${process.env.OPERATOR_NAME ?? 'operator'}`
const EXAMPLES = 6
const SAMPLE = 200

function arg(name: string): string | null {
  const i = process.argv.indexOf(name)
  return i < 0 ? null : (process.argv[i + 1] ?? '')
}

function stop(message: string): never {
  console.log(message)
  process.exit(1)
}

async function main(): Promise<void> {
  const known = new Set(['--fleet', '--page', '--text', '--run', '--off'])
  for (const a of process.argv.slice(2)) if (a.startsWith('--') && !known.has(a)) stop(`Unknown option ${a}`)

  const slug = (arg('--fleet') ?? DEFAULT_CATEGORY_SLUG).trim().toLowerCase()
  const page = arg('--page')?.trim().replace(/^@/, '').toLowerCase() ?? null
  const settings = await getSettings()
  const memberships = await readCategoryMemberships()
  const senders = await prisma.senderAccount.findMany({ where: { fleetMember: true }, orderBy: { handle: 'asc' } })
  if (page !== null && !senders.some((s) => s.handle === page)) stop(`@${page} is not one of the pages in the rotation.`)

  const current = templateForSettings(settings, [slug], [slug])
  if (!current.ok) stop(`There is no message for the "${slug}" fleet: ${current.detail}`)

  const key = introTemplateKey(slug, page)

  if (process.argv.includes('--off')) {
    if (process.argv.includes('--run')) stop('Give --run or --off, not both.')
    const gone = await prisma.setting.deleteMany({ where: { key } })
    if (gone.count > 0) {
      await prisma.auditLog.create({
        data: { actor: ACTOR, action: 'setting.changed', entity: `Setting:${key}`, detail: 'personalised first message switched off' },
      })
    }
    console.log(gone.count > 0 ? `Switched off (${key}).` : `It was not on (${key}).`)
    return
  }

  const text = (arg('--text') ?? personalise(current.body) ?? '').trim()
  if (text === '') stop('The current message does not open with "Hi,", so give the wording with --text.')
  const problem = checkIntroTemplate(text)
  if (problem) stop(problem)

  const inForce = introTemplateFor(settings.introTemplates, slug, page ?? '')
  console.log(inForce === null ? 'Personalised wording is OFF now.\n' : inForce === text ? 'This wording is ON now.\n' : `ON NOW, a different wording:\n${inForce}\n`)
  console.log(`WORDING (${slug}${page ? `, @${page} only` : ''})\n${text}\n`)

  /* Routes whose page has never written: the ones a first message could go out on. */
  const pairs = await prisma.outreachPair.findMany({
    where: {
      sender: { fleetMember: true, ...(page ? { handle: page } : {}) },
      target: { role: 'PROSPECT', optedOut: false, isVerified: true },
      attempts: { none: { status: { in: [...DELIVERED_STATUSES] } } },
    },
    include: { sender: true, target: true },
    orderBy: [{ target: { createdAt: 'desc' } }, { sender: { handle: 'asc' } }],
  })
  const reasons = { 'no-recent-post': 0, 'not-clearly-theirs': 0, 'already-told': 0 }
  const seen = new Set<string>()
  const rendered: { to: string; from: string; body: string; named: boolean; appears: boolean; campaignId: string | null; args: Parameters<typeof composeIntroduction>[0] }[] = []
  const wanted: typeof pairs = []
  for (const p of pairs) {
    if (wanted.length >= SAMPLE) break
    if (seen.has(p.targetId)) continue
    const fleets = routeFleets(
      categoriesFor(memberships.bySenderHandle, p.sender.handle),
      categoriesFor(memberships.byTargetHandle, p.target.handle),
    )
    if (!fleets.includes(slug)) continue
    seen.add(p.targetId)
    wanted.push(p)
  }
  let held = 0
  let politicians = 0
  let unchecked = 0
  const budget = { calls: Number.POSITIVE_INFINITY }
  const about = new Map<string, ReadonlySet<string>>()
  for (let i = 0; settings.recipientCheck && i < wanted.length; i += 8) {
    await Promise.all(
      wanted.slice(i, i + 8).map(async (p) => {
        const c = await checkRecipient(p.target, budget)
        if (c.state === 'ok') about.set(p.targetId, c.about)
        else if (c.politician) politicians += 1
        else if (c.state === 'held') held += 1
        else unchecked += 1
      }),
    )
  }
  for (const p of wanted) {
    if (settings.recipientCheck && !about.has(p.targetId)) continue
    const args = {
      template: text,
      target: p.target,
      targetId: p.targetId,
      pageName: p.sender.personaBrand,
      now: new Date(),
      about: about.get(p.targetId),
    }
    const r = await composeIntroduction({ ...args, readPost: false })
    if (r.why) reasons[r.why] += 1
    rendered.push({ to: p.target.handle, from: p.sender.handle, body: r.body, named: r.campaignId !== null, appears: r.appearance !== null, campaignId: r.campaignId, args })
  }

  const named = rendered.filter((r) => r.named)
  const theirs = named.filter((r) => !r.appears)
  const appearing = named.filter((r) => r.appears)
  const plain = rendered.filter((r) => !r.named)
  console.log(`EXAMPLES (nothing is sent)\n`)
  if (!process.env.DEEPSEEK_API_KEY) console.log('No DEEPSEEK_API_KEY on this machine, so posts are not read: every example shows the plain opening.\n')
  const examples = await Promise.all(
    [...theirs.slice(0, 3), ...appearing.slice(0, EXAMPLES), ...plain.slice(0, 1)].map(async (r) => {
      if (!r.named) return { ...r, source: '   (no recent campaign of theirs to name)', post: '' }
      const post = await prisma.detectedCampaign.findUnique({ where: { id: r.campaignId! }, select: { caption: true, permalink: true } })
      const { body } = await composeIntroduction(r.args)
      return {
        ...r,
        body,
        source: body === r.body ? '   (plain opening)' : `   (written from the post${r.appears ? ', they appear on it' : ''})`,
        post: `THE POST: ${post?.permalink ?? ''}\n"${(post?.caption ?? '').replace(/\s+/g, ' ').slice(0, 220)}"\n`,
      }
    }),
  )
  for (const e of examples) console.log(`@${e.from} → @${e.to}${e.source}\n${e.post}MESSAGE: ${e.body}\n`)
  console.log(
    `Of the ${wanted.length} newest companies a page has not written to:\n` +
      `  ${politicians} get NO message: a politician or government account\n` +
      `  ${held} get NO message: not part of what the post promotes (list: pnpm ig:cross-check)\n` +
      (unchecked > 0 ? `  ${unchecked} get no message yet: the check did not answer\n` : '') +
      `  ${theirs.length} would hear about their own campaign\n` +
      `  ${appearing.length} would hear "we saw you tagged in …" about a campaign they appear on\n` +
      `  ${reasons['no-recent-post']} have had no paid post in 14 days\n` +
      `  ${reasons['not-clearly-theirs']} have one we should not speak of (not tagged or mentioned, or the page’s own event)\n` +
      `  ${reasons['already-told']} have already been told about theirs by another page`,
  )

  if (!process.argv.includes('--run')) {
    console.log('\nNothing changed. Add --run to switch this wording on for new drafts.')
    return
  }
  await setSetting(key, text)
  await prisma.auditLog.create({
    data: { actor: ACTOR, action: 'setting.changed', entity: `Setting:${key}`, detail: `personalised first message switched on: ${text}` },
  })
  console.log(`\nSwitched on (${key}). New drafts use it; drafts already waiting keep their wording. Undo: same command with --off.`)
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })

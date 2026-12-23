/**
 * `pnpm ig:update-messages` — our name, the size of our network and a personal opening in the
 * messages that lack them: every other fleet's first message, and every fleet's follow-up.
 * Shows the text before and after and changes nothing without --run. Sends nothing.
 */
import { prisma } from '@/lib/db'
import { getSettings, setSetting } from '@/lib/settings'
import { FOLLOW_UP_DEFAULT_KEY, followUpPostReference, followUpTemplateKey, renderFollowUp } from '@/outreach/followUpTemplate'
import { checkIntroTemplate, introTemplateKey, introduceInFollowUp, personalise, plainOpening, renderIntroduction } from '@/outreach/introTokens'
import { rewordWaitingFollowUps } from '@/outreach/refreshIntroductions'
import { DEFAULT_CATEGORY_SLUG } from '@/outreach/senderCategories'
import { checkFollowUpBody } from '@/outreach/templateGuard'

const ACTOR = `cli:${process.env.OPERATOR_NAME ?? 'operator'}`

async function save(key: string, text: string, before: string): Promise<void> {
  await setSetting(key, text)
  await prisma.auditLog.create({ data: { actor: ACTOR, action: 'setting.changed', entity: `Setting:${key}`, detail: `new wording: ${text}\nbefore: ${before}` } })
}

async function main(): Promise<void> {
  const extra = process.argv.slice(2).filter((a) => a !== '--run')
  if (extra.length > 0) throw new Error(`Unknown option ${extra[0]}`)
  const run = process.argv.includes('--run')
  const settings = await getSettings()
  const reference = followUpPostReference({ postedAt: new Date(), subject: 'Example Film' })
  let changes = 0

  for (const [slug, body] of settings.fleetTemplateBodies) {
    if (slug === DEFAULT_CATEGORY_SLUG) continue
    const key = introTemplateKey(slug)
    console.log(`== ${slug.toUpperCase()} FIRST MESSAGE ==`)
    if (settings.introTemplates.has(key)) {
      console.log('Already personalised.\n')
      continue
    }
    const next = personalise(body)
    const problem = next === null ? 'it does not open with "Hi,"' : checkIntroTemplate(next)
    if (next === null || problem) {
      console.log(`NOT CHANGED: ${problem}\nNOW: ${body}\n`)
      continue
    }
    changes += 1
    console.log(`NOW: ${body}\n\nNEW, example: ${renderIntroduction(next, { name: 'Example Brand', opening: plainOpening(reference) })}\n`)
    if (run) await save(key, next, body)
  }

  const followUps = new Map(settings.followUpBodies)
  if (settings.followUpBody) followUps.set(DEFAULT_CATEGORY_SLUG, settings.followUpBody)
  for (const [slug, body] of followUps) {
    console.log(`== ${slug.toUpperCase()} FOLLOW-UP ==`)
    const next = introduceInFollowUp(body)
    if (next === body.trim()) {
      console.log('Already updated.\n')
      continue
    }
    const verdict = next === null ? { ok: false as const, reason: 'it has no first sentence to add to' } : checkFollowUpBody(next)
    if (next === null || !verdict.ok) {
      console.log(`NOT CHANGED: ${verdict.ok ? '' : verdict.reason}\nNOW: ${body}\n`)
      continue
    }
    changes += 1
    if (run) await save(slug === DEFAULT_CATEGORY_SLUG ? FOLLOW_UP_DEFAULT_KEY : followUpTemplateKey(slug), next, body)
    const n = await rewordWaitingFollowUps({ from: body, to: next, actor: ACTOR, run })
    console.log(`NOW: ${renderFollowUp(body, reference)}\n\nNEW: ${renderFollowUp(next, reference)}\n\nWaiting follow-ups ${run ? 'reworded' : 'that would be reworded'}: ${n}\n`)
  }

  console.log(
    changes === 0 ? 'Nothing to change.'
    : run ? 'DONE. Waiting marketing first messages are rewritten within about 15 minutes.'
    : 'Nothing changed yet. Add --run to switch these on.',
  )
}

main()
  .then(() => process.exit(0))
  .catch((err: unknown) => {
    console.error(err)
    process.exit(1)
  })

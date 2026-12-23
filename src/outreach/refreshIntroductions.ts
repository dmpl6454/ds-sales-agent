import type { OutreachAttempt } from '@/generated/prisma/client'
import { prisma } from '@/lib/db'
import type { RuntimeSettings } from '@/lib/settings'
import { composeIntroduction } from './compose'
import { SINGLE_TEMPLATE_MIDDLE, defaultFleetBody, templateForSettings } from './fleetTemplate'
import { FOLLOW_UP_POST_TOKEN, renderFollowUp } from './followUpTemplate'
import { introTemplateFor } from './introTokens'
import { checkRecipient, type CheckBudget } from './recipientCheck'
import { readCategoryMemberships } from './categories'
import { categoriesFor } from './senderCategories'

/** Each may cost one model call; the soonest to be sent go first and the rest wait a pass. */
export const REFRESHES_PER_PASS = 60
const AT_ONCE = 4

/** Swap a waiting draft for one with new words. False when it left the queue first. */
export async function replaceWaitingDraft(
  a: OutreachAttempt,
  next: { body: string; campaignId: string | null },
  actor: string,
): Promise<boolean> {
  return prisma.$transaction(async (tx) => {
    const claimed = await tx.outreachAttempt.updateMany({
      where: { id: a.id, status: 'READY', renderedBody: a.renderedBody },
      data: { status: 'SKIPPED', error: 'replaced by newer wording' },
    })
    if (claimed.count === 0) return false
    const row = await tx.outreachAttempt.create({
      data: {
        pairId: a.pairId,
        senderId: a.senderId,
        targetId: a.targetId,
        campaignId: next.campaignId,
        variantId: a.variantId,
        touchNumber: a.touchNumber,
        renderedBody: next.body,
        status: 'READY',
        queuedAt: a.queuedAt,
        attempts: a.attempts,
      },
    })
    await tx.auditLog.create({
      data: { actor, action: 'attempt.reworded', entity: `OutreachAttempt:${row.id}`, detail: `replaces ${a.id}` },
    })
    return true
  })
}

/** Waiting follow-ups written from `from`, reworded with `to`, about the same post. */
export async function rewordWaitingFollowUps(args: { from: string; to: string; actor: string; run: boolean }): Promise<number> {
  const parts = args.from.trim().split(FOLLOW_UP_POST_TOKEN)
  if (parts.length !== 2) return 0
  const [before, after] = parts as [string, string]
  const waiting = await prisma.outreachAttempt.findMany({ where: { status: 'READY' } })
  let done = 0
  for (const a of waiting) {
    const b = a.renderedBody.trim()
    if (!b.startsWith(before) || !b.endsWith(after) || b.length <= before.length + after.length) continue
    const body = renderFollowUp(args.to, b.slice(before.length, b.length - after.length))
    if (body === b) continue
    if (!args.run || (await replaceWaitingDraft(a, { body, campaignId: a.campaignId }, args.actor))) done += 1
  }
  return done
}

/**
 * REWRITE WAITING PLAIN INTRODUCTIONS IN THE PERSONALISED WORDING (Sudhanshu, 23 Dec: "why
 * still old message to everyone?").
 *
 * A body is frozen when the draft is written, so switching the personalised message on changed
 * only drafts written afterwards: everything already queued kept going out in the old words.
 *
 * REPLACED, never edited in place. The Mac reads a draft, asks the gate, and claims it by
 * STATUS a few seconds later, sending the bytes it read: an edit landing in between would leave
 * our record naming words the recipient never got, which the reply reader compares against. So
 * the old row is moved READY → SKIPPED inside the transaction that writes the new one; a claim
 * that got there first wins, and nothing is written.
 *
 * Only a first message whose body IS the plain standard one, so a personalised or hand-edited
 * draft never matches and nothing is rewritten twice. A draft a person prepared is left alone.
 */
export async function refreshPlainIntroductions(args: {
  settings: RuntimeSettings
  actor: string
  budget: CheckBudget | null
  now: Date
}): Promise<{ rewritten: number; left: number }> {
  const { settings, now } = args
  if (!settings.singleTemplate || settings.introTemplates.size === 0) return { rewritten: 0, left: 0 }

  const plain = new Set([SINGLE_TEMPLATE_MIDDLE, defaultFleetBody(settings), ...settings.fleetTemplateBodies.values()].map((b) => b.trim()))
  const waiting = await prisma.outreachAttempt.findMany({
    where: { status: 'READY', touchNumber: 1 },
    include: { sender: true, target: true },
    orderBy: { queuedAt: 'asc' },
  })
  const old = waiting.filter((a) => plain.has(a.renderedBody.trim()))
  if (old.length === 0) return { rewritten: 0, left: 0 }

  const [memberships, touched] = await Promise.all([
    readCategoryMemberships(),
    prisma.auditLog.findMany({
      where: { entity: { in: old.map((a) => `OutreachAttempt:${a.id}`) }, action: { in: ['attempt.edited', 'ondemand.prepared'] } },
      select: { entity: true },
    }),
  ])
  const byPerson = new Set(touched.map((t) => t.entity))
  const work = old.flatMap((a) => {
    if (byPerson.has(`OutreachAttempt:${a.id}`)) return []
    const fleet = templateForSettings(
      settings,
      categoriesFor(memberships.bySenderHandle, a.sender.handle),
      categoriesFor(memberships.byTargetHandle, a.target.handle),
    )
    const template = fleet.ok ? introTemplateFor(settings.introTemplates, fleet.slug, a.sender.handle) : null
    return template === null ? [] : [{ a, template }]
  })

  let rewritten = 0
  const batch = work.slice(0, REFRESHES_PER_PASS)
  for (let i = 0; i < batch.length; i += AT_ONCE) {
    const done = await Promise.all(
      batch.slice(i, i + AT_ONCE).map(async ({ a, template }) => {
        let about: ReadonlySet<string> | undefined
        if (args.budget) {
          const check = await checkRecipient(a.target, args.budget)
          if (check.state !== 'ok') return false
          about = check.about
        }
        const { body, campaignId } = await composeIntroduction({
          template,
          target: a.target,
          targetId: a.targetId,
          pageName: a.sender.personaBrand,
          now,
          about,
        })
        return replaceWaitingDraft(a, { body, campaignId: campaignId ?? a.campaignId }, args.actor)
      }),
    )
    rewritten += done.filter(Boolean).length
  }
  return { rewritten, left: work.length - rewritten }
}

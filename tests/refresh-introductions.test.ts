import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openOutreachDb, seedDelivery, seedDraft, seedPair, seedSender, seedTarget, seedVariants, senderId, setSetting, targetId } from './helpers/outreach-db'

/* Waiting plain introductions take the personalised wording; nothing else is touched. */
vi.stubGlobal('fetch', () => {
  throw new Error('reached the network')
})
const race = { before: async (): Promise<void> => {} }
vi.mock('@/outreach/compose', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/outreach/compose')>()
  return {
    ...real,
    composeIntroduction: async (a: Parameters<typeof real.composeIntroduction>[0]) => {
      const out = await real.composeIntroduction(a)
      await race.before()
      return out
    },
  }
})

const db = await openOutreachDb('refresh-introductions')
const { prisma } = await import('@/lib/db')
const { getSettings } = await import('@/lib/settings')
const { SINGLE_TEMPLATE_MIDDLE } = await import('@/outreach/fleetTemplate')
const { personalise, introduceInFollowUp, AGENCY, NETWORK_LINE } = await import('@/outreach/introTokens')
const { refreshPlainIntroductions, rewordWaitingFollowUps } = await import('@/outreach/refreshIntroductions')
afterAll(() => db.close(prisma))

const NOW = new Date('2026-12-23T09:00:00.000Z')
const OLD = new Date('2026-12-10T09:00:00.000Z')
const A = senderId('alpha')
const run = async () => refreshPlainIntroductions({ settings: await getSettings(), actor: 'planner', budget: null, now: NOW })
const draft = async (t: string, over: Partial<Parameters<typeof seedDraft>[1]> = {}) => {
  await seedTarget(prisma, { handle: t })
  const pair = await seedPair(prisma, A, targetId(t))
  return (await seedDraft(prisma, { pairId: pair.id, status: 'READY', touchNumber: 1, body: SINGLE_TEMPLATE_MIDDLE, queuedAt: OLD, ...over })).id
}
const rows = (t: string) => prisma.outreachAttempt.findMany({ where: { targetId: targetId(t) }, orderBy: { status: 'asc' } })

beforeEach(async () => {
  race.before = async () => {}
  await prisma.auditLog.deleteMany({})
  await prisma.outreachAttempt.deleteMany({})
  await prisma.outreachPair.deleteMany({})
  await prisma.messageVariant.deleteMany({})
  await prisma.categoryTarget.deleteMany({})
  await prisma.categorySender.deleteMany({})
  await prisma.category.deleteMany({})
  await prisma.targetAccount.deleteMany({})
  await prisma.senderAccount.deleteMany({})
  await prisma.setting.deleteMany({})
  await seedSender(prisma, { handle: 'alpha' })
  await seedVariants(prisma, A)
  await setSetting(prisma, 'introTemplate:bollywood', personalise(SINGLE_TEMPLATE_MIDDLE)!)
})

describe('refreshPlainIntroductions', () => {
  it('replaces a waiting plain introduction once, keeping its place in the queue', async () => {
    const id = await draft('brand')
    expect(await run()).toEqual({ rewritten: 1, left: 0 })
    const [ready, skipped] = await rows('brand')
    expect(skipped).toMatchObject({ id, status: 'SKIPPED', renderedBody: SINGLE_TEMPLATE_MIDDLE })
    expect(ready).toMatchObject({ status: 'READY', touchNumber: 1, queuedAt: OLD })
    expect(ready!.renderedBody).toContain(NETWORK_LINE)
    expect(ready!.renderedBody).not.toMatch(/[{}[\]]/)
    expect(await run()).toEqual({ rewritten: 0, left: 0 })
  })

  it('a send that claimed the draft first wins, and no second draft is written', async () => {
    const id = await draft('brand')
    race.before = async () => {
      await prisma.outreachAttempt.update({ where: { id }, data: { status: 'SENDING' } })
    }
    expect((await run()).rewritten).toBe(0)
    expect((await rows('brand')).map((r) => r.status)).toEqual(['SENDING'])
  })

  it('leaves a delivered message, another wording, a follow-up and a prepared draft alone', async () => {
    await seedTarget(prisma, { handle: 'sent' })
    await seedDelivery(prisma, { pairId: (await seedPair(prisma, A, targetId('sent'))).id, sentAt: OLD, touchNumber: 1, body: SINGLE_TEMPLATE_MIDDLE })
    await draft('edited', { body: 'Hi, a message a person wrote for this company by hand.' })
    await draft('second', { touchNumber: 2 })
    const prepared = await draft('prepared')
    await prisma.auditLog.create({ data: { actor: 'x', action: 'ondemand.prepared', entity: `OutreachAttempt:${prepared}` } })
    expect(await run()).toEqual({ rewritten: 0, left: 0 })
  })

  it('does nothing while the personalised wording is off', async () => {
    await prisma.setting.deleteMany({})
    await draft('brand')
    expect(await run()).toEqual({ rewritten: 0, left: 0 })
  })
})

describe('follow-ups', () => {
  const FROM = 'Hi,We saw {{post}} — we can put that same campaign in front of 300M+ views a day across our network. Happy to talk tomorrow if useful. +916000189766 - Kapil'
  const POST = 'your Toxic placement on 30 Aug'

  it('says who we are after the sentence about the post, once', () => {
    const to = introduceInFollowUp(FROM)!
    expect(to.startsWith('Hi,We saw {{post}} — ')).toBe(true)
    expect(to).toContain(`network. We are ${AGENCY}, and we have more than 100 pages`)
    expect(to.endsWith('Happy to talk tomorrow if useful. +916000189766 - Kapil')).toBe(true)
    expect(to.split('{{post}}')).toHaveLength(2)
    expect(introduceInFollowUp(to)).toBe(to)
    expect(introduceInFollowUp('Hi,We saw {{post}} and would like to talk')).toBeNull()
  })

  it('rewords only waiting messages written from that text, keeping their post', async () => {
    const id = await draft('brand', { touchNumber: 2, body: FROM.replace('{{post}}', POST) })
    await draft('other', { touchNumber: 2, body: 'Hi, something a person wrote about a different matter.' })
    const to = introduceInFollowUp(FROM)!
    const args = { from: FROM, to, actor: 'x' }
    expect(await rewordWaitingFollowUps({ ...args, run: false })).toBe(1)
    expect((await rows('brand')).map((r) => r.id)).toEqual([id])
    expect(await rewordWaitingFollowUps({ ...args, run: true })).toBe(1)
    const [ready] = await rows('brand')
    expect(ready).toMatchObject({ status: 'READY', touchNumber: 2, renderedBody: to.replace('{{post}}', POST) })
    expect((await rows('other')).map((r) => r.status)).toEqual(['READY'])
    expect(await rewordWaitingFollowUps({ ...args, run: true })).toBe(0)
  })
})

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { openOutreachDb, seedDelivery, targetId, seedPair, seedPost, seedSender, seedTarget, seedVariants, setSetting } from './helpers/outreach-db'

/**
 * PERSONALISED FIRST MESSAGES (22 Dec): the grammar, then the REAL planner writing one. What
 * must hold: a campaign is named only when it is truthfully theirs, the named post is the one
 * claimed, and the result is still recognised as an introduction (H5 depends on it).
 */
vi.mock('@/detection/igHttp', async (o) => ({
  ...(await o<typeof import('@/detection/igHttp')>()),
  igGet: async () => {
    throw new Error('network')
  },
}))

/* No test may reach the model: a laptop's .env can hold a real key. */
process.env.DEEPSEEK_API_KEY = ''
process.env.DRY_RUN = 'false'
process.env.MAX_TOTAL_SENDS = 'unlimited'
process.env.HOOK_MAX_AGE_HOURS = '72'
process.env.DETECTION_CUTOFF = ''

const db = await openOutreachDb('intro-tokens')
const { prisma } = await import('@/lib/db')
const { composeIntroduction } = await import('@/outreach/compose')
const { getSettings } = await import('@/lib/settings')
const { runOutreach } = await import('@/outreach/plan')
const { isStandardMessageBody, templateForSettings, SINGLE_TEMPLATE_MIDDLE } = await import('@/outreach/fleetTemplate')
const { checkTemplateBody } = await import('@/outreach/templateGuard')
const { checkIntroTemplate, introTemplateFor, introTemplateKey, NETWORK_LINE, personalise, plainOpening, renderIntroduction, renderedFrom } = await import(
  '@/outreach/introTokens'
)

const T = personalise(SINGLE_TEMPLATE_MIDDLE)!
const REST = T.slice('Hi {{name}}, {{opening}} '.length)
const PLAIN = 'we saw your Toxic placement on 12 Dec and would love to amplify it further.'

describe('the grammar', () => {
  it('fills the greeting and the campaign', () => {
    expect(renderIntroduction(T, { name: 'Nykaa', opening: plainOpening('your Toxic placement on 12 Dec') })).toBe(
      `Hi Nykaa, ${PLAIN} ${REST}`,
    )
  })
  it('reads naturally when we know neither', () => {
    expect(renderIntroduction(T, {})).toBe(`Hi, ${REST}`)
  })
  it('states the size of the network once, after the first sentence, and keeps the rest', () => {
    expect(REST.split(NETWORK_LINE)).toHaveLength(2)
    expect(REST.replace(`${NETWORK_LINE} `, '').replace('Digital Sukoon, ', '')).toBe(SINGLE_TEMPLATE_MIDDLE.slice('Hi,'.length))
  })
  it('names the agency exactly once, whatever the message opens with', () => {
    expect(REST).toMatch(/^We’re Digital Sukoon, an Entertainment/)
    for (const m of ['Hi,one line with no full stop', 'Hi,Our pages reach many. Call us.', "Hi, We're a network. Call us.", 'Hi,Digital Sukoon here. Call us.']) {
      expect(personalise(m)!.split('Digital Sukoon'), m).toHaveLength(2)
    }
  })
  it('keeps a $ in a name', () => {
    expect(renderIntroduction('Hi {{name}}, x', { name: 'A$&B' })).toBe('Hi A$&B, x')
  })
  it('refuses unknown tokens, stray braces, bad brackets, and text too short without its options', () => {
    const long = 'x'.repeat(60)
    for (const bad of [`Hi {{brand}} ${long}`, `Hi {name} ${long}`, `[[ ${long}`, `[[ a [[ b ]] ]] ${long}`, `Hi [[{{campaign}} ${long}]]`]) {
      expect(checkIntroTemplate(bad), bad).not.toBeNull()
    }
    expect(checkIntroTemplate(T)).toBeNull()
  })
  it('the STANDARD message box still refuses tokens — older builds would send the braces', () => {
    expect(checkTemplateBody(T).ok).toBe(false)
  })
  it("a page's own wording wins over the fleet's", () => {
    const m = new Map([[introTemplateKey('bollywood'), 'fleet'], [introTemplateKey('bollywood', 'alpha'), 'own']])
    expect(introTemplateFor(m, 'bollywood', 'alpha')).toBe('own')
    expect(introTemplateFor(m, 'bollywood', 'bravo')).toBe('fleet')
    expect(introTemplateFor(m, 'marketing', 'alpha')).toBeNull()
  })
  it('recognises its own renderings even where whitespace was tidied, and nothing else', () => {
    const odd = `Hi {{name}} , we  run  pages .  ${'y'.repeat(50)}`
    expect(renderedFrom(renderIntroduction(odd, { name: 'Zee' }), odd)).toBe(true)
    expect(renderedFrom('Hi,We saw your Toxic placement on 12 Dec — happy to talk tomorrow', T)).toBe(false)
  })
})

describe('the real planner', () => {
  const NOW = new Date()
  const ago = (h: number) => new Date(NOW.getTime() - h * 3600_000)

  beforeEach(async () => {
    await prisma.outreachAttempt.deleteMany()
    await prisma.outreachPair.deleteMany()
    await prisma.detectedCampaign.deleteMany()
    await prisma.messageVariant.deleteMany()
    await prisma.targetAccount.deleteMany()
    await prisma.senderAccount.deleteMany()
    await prisma.setting.deleteMany()
    const s = await seedSender(prisma, { handle: 'alpha' })
    await seedVariants(prisma, s.id)
    const chan = await seedTarget(prisma, { handle: 'rivalpage', role: 'WATCH', kind: 'CHANNEL', displayName: 'Rival Page' })
    const t = await seedTarget(prisma, { handle: 'loveco', displayName: 'Love Lottery' })
    await seedPair(prisma, s.id, t.id)
    await seedPost(prisma, { shortcode: 'P1', channelId: chan.id, postedAt: ago(5), caption: 'with @loveco', brands: '["Love Lottery Film"]' })
  })
  afterAll(async () => {
    await db.close(prisma)
  })
  const draft = () => prisma.outreachAttempt.findFirstOrThrow({ where: { status: 'READY' } })

  it('switched off, the first message is the plain one, byte for byte', async () => {
    await runOutreach()
    expect((await draft()).renderedBody).toBe(SINGLE_TEMPLATE_MIDDLE)
  })

  it('switched on, it greets by name, names their campaign, claims that post, and names no rival', async () => {
    await setSetting(prisma, introTemplateKey('bollywood'), T)
    await runOutreach()
    const d = await draft()
    expect(d.renderedBody).toMatch(/^Hi Love Lottery, we saw your Love Lottery Film placement on \d+ \w+ and would love to amplify it further\. We/)
    expect(d.renderedBody.toLowerCase()).not.toContain('rival')
    expect(d.campaignId).toBe('c_P1')
    expect(isStandardMessageBody(d.renderedBody, await getSettings())).toBe(true)
  })

  it('with a model, the opening is written from the post; an invented one falls back to the plain line', async () => {
    const say = (opening: string) =>
      vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ opening }) } }] })))
    const good = 'we saw the new Love Lottery Film from your team and would love to take it to a wider audience.'
    vi.stubEnv('DEEPSEEK_API_KEY', 'k')
    try {
      await setSetting(prisma, introTemplateKey('bollywood'), T)
      say(good)
      await runOutreach()
      const d = await draft()
      expect(d.renderedBody).toBe(`Hi Love Lottery, ${good} ${REST}`)
      expect(d.campaignId).toBe('c_P1')
      expect(isStandardMessageBody(d.renderedBody, await getSettings())).toBe(true)

      await prisma.outreachAttempt.deleteMany()
      say(good.replace('your team', 'Salman Khan'))
      await runOutreach()
      expect((await draft()).renderedBody).toContain('we saw your Love Lottery Film placement on')
    } finally {
      vi.unstubAllEnvs()
      vi.unstubAllGlobals()
    }
  })

  /* An earlier page's message to the same company, sent long enough ago to allow another. */
  async function toldBefore(body: string) {
    const bravo = await seedSender(prisma, { handle: 'bravo' })
    await seedVariants(prisma, bravo.id)
    const { id } = await seedPair(prisma, bravo.id, targetId('loveco'))
    await seedDelivery(prisma, { pairId: id, sentAt: ago(24 * 10), touchNumber: 1, body, campaignId: 'c_P1' })
  }
  const intro = () => prisma.targetAccount.findFirstOrThrow({ where: { handle: 'loveco' } }).then((target) =>
    composeIntroduction({ template: T, target, targetId: target.id, pageName: null, now: NOW }))

  it('a five-day-old post is still named, a month-old one is not', async () => {
    await prisma.detectedCampaign.updateMany({ data: { postedAt: ago(24 * 5) } })
    expect((await intro()).campaignId).toBe('c_P1')
    await prisma.detectedCampaign.updateMany({ data: { postedAt: ago(24 * 30) } })
    expect(await intro()).toMatchObject({ campaignId: null, why: 'no-recent-post' })
  })
  it('a post claimed by a plain message that never mentioned it can still be named', async () => {
    await toldBefore(SINGLE_TEMPLATE_MIDDLE)
    expect((await intro()).campaignId).toBe('c_P1')
  })
  it('a campaign another page already spoke about is not repeated, even from another copy of the post', async () => {
    await toldBefore('Hi,We saw your Love Lottery Film placement on 1 Dec')
    await seedPost(prisma, { shortcode: 'P2', channelId: targetId('rivalpage'), postedAt: ago(2), caption: '@loveco', brands: '["Love Lottery Film"]' })
    expect(await intro()).toMatchObject({ campaignId: null, why: 'already-told', body: `Hi Love Lottery, ${REST}` })
  })
  it('a post naming only them is "your campaign"; one naming a second brand is not', async () => {
    await prisma.detectedCampaign.updateMany({ data: { brands: '["Love Lottery","@loveco","Rival Page"]' } })
    expect((await intro()).body).toMatch(/^Hi Love Lottery, we saw your campaign on \d+ \w+ and would love/)
    await prisma.detectedCampaign.updateMany({ data: { brands: '["Love Lottery","otherbrand"]' } })
    expect((await intro()).body).not.toContain('your campaign')
  })

  it('on somebody else\u2019s campaign, says only that they were tagged or mentioned', async () => {
    await prisma.detectedCampaign.updateMany({ data: { brands: '["Haiwaan","Thespian Films"]' } })
    expect((await intro()).body).toMatch(/^Hi Love Lottery, we saw the campaign post you were mentioned in on \d+ \w+ and/)
    await prisma.detectedCampaign.updateMany({ data: { taggedAccounts: '["loveco"]' } })
    expect(await intro()).toMatchObject({ campaignId: 'c_P1', appearance: 'tagged' })
    /* Told once about Haiwaan by any page, never again. */
    await toldBefore('Hi, we saw you tagged in the launch of Haiwaan.')
    expect(await intro()).toMatchObject({ campaignId: null, why: 'already-told' })
  })
  it('their own campaign wins over a newer post they merely appear on', async () => {
    await seedPost(prisma, { shortcode: 'P2', channelId: targetId('rivalpage'), postedAt: ago(1), caption: '@loveco', brands: '["Haiwaan","Other Co"]' })
    expect(await intro()).toMatchObject({ campaignId: 'c_P1', appearance: null })
  })
  it('says nothing about a post promoting the publisher\u2019s own event', async () => {
    await prisma.detectedCampaign.updateMany({ data: { brands: '["@rivalpageevents","Festive Marketing Camp"]' } })
    expect(await intro()).toMatchObject({ campaignId: null, why: 'not-clearly-theirs' })
  })

  it('a name in the wording alone, with no tag or mention, is not used', async () => {
    await prisma.detectedCampaign.updateMany({ data: { caption: 'no handle here', brands: '["Love Lottery","Somebody Else"]' } })
    await setSetting(prisma, introTemplateKey('bollywood'), T)
    await runOutreach()
    expect((await draft()).renderedBody).toBe(`Hi Love Lottery, ${REST}`)
  })

  it('the row does not change what an older build reads', async () => {
    await setSetting(prisma, introTemplateKey('bollywood'), T)
    expect(templateForSettings(await getSettings(), [], [])).toMatchObject({ body: SINGLE_TEMPLATE_MIDDLE })
  })
})

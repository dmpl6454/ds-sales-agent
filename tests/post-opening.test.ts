import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const calls = vi.hoisted(() => [] as { ok?: boolean }[])
vi.mock('@/lib/modelCall', () => ({ recordModelCall: async (a: { ok?: boolean }) => void calls.push(a) }))
const { checkOpening, resetOpeningRestForTests, writeOpening } = await import('@/outreach/postOpening')

const INPUT = {
  recipientName: 'KVN Productions',
  handle: 'kvn.productions',
  subjects: ['Toxic'],
  appearance: null,
  caption: 'The trailer of Toxic is here! #Yash and #KiaraAdvani in a dark new world. In cinemas soon. @viralbhayani',
  frameText: 'TOXIC TRAILER OUT NOW',
  watchChannels: [{ handle: 'viralbhayani', displayName: 'Viral Bhayani' }],
}
const GOOD = 'we loved the trailer of Toxic with Yash and Kiara in that dark new world, and would love to take it to a wider audience.'

describe('checkOpening', () => {
  it('accepts a sentence that only says what the post says', () => {
    expect(checkOpening(GOOD, INPUT)).toBeNull()
  })
  it.each([
    ['a name not in the post', GOOD.replace('Yash', 'Salman')],
    ['a rival page', GOOD.replace('the trailer', 'on Viral Bhayani the trailer')],
    ['a number', GOOD.replace('dark', '2 dark')],
    ['a figure in words', GOOD.replace('wider audience', 'million people')],
    ['a claim about us', GOOD.replace('a wider audience', 'our pages')],
    ['a performance claim', GOOD.replace('dark new world', 'viral world')],
    ['calling it paid', GOOD.replace('the trailer', 'the paid trailer')],
    ['no subject', GOOD.replace('Toxic', 'the film')],
    ['two sentences', GOOD.replace(', and would', '. We would')],
    ['a handle', GOOD.replace('Yash', '@yash')],
    ['a link', GOOD.replace('Yash', 'toxic.com')],
    ['a greeting first', `Hi team, ${GOOD}`],
    ['far too long', GOOD.replace('dark', 'dark '.repeat(40).trim())],
  ])('refuses %s', (_n, s) => {
    expect(checkOpening(s, INPUT)).not.toBeNull()
  })
})

describe('someone who only appears on the post', () => {
  const ON = { ...INPUT, subjects: ['Yash', 'Toxic'], appearance: 'tagged' as const }
  const ok = 'we saw you tagged in the trailer launch of Toxic with Yash, and would love to take it to a wider audience.'
  it('may be told they were tagged in it', () => {
    expect(checkOpening(ok, ON)).toBeNull()
  })
  it.each([
    ['calls it theirs', ok.replace('the trailer launch', 'the launch of your trailer')],
    ['says what they did', ok.replace('with Yash', 'and you with Yash')],
    ['drops the opening words', ok.replace('we saw you tagged in', 'we loved')],
    ['says mentioned when it was a tag', ok.replace('tagged', 'mentioned')],
    ['names nothing on the post', ok.replace('Toxic with Yash', 'the new film')],
  ])('refuses a line that %s', (_n, s) => {
    expect(checkOpening(s, ON)).not.toBeNull()
  })
})

describe('writeOpening', () => {
  const reply = (content: string, status = 200) =>
    vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status }))
  beforeEach(() => {
    calls.length = 0
    resetOpeningRestForTests()
    vi.stubEnv('DEEPSEEK_API_KEY', 'k')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })
  it('returns a checked sentence', async () => {
    vi.stubGlobal('fetch', reply(JSON.stringify({ opening: GOOD })))
    expect(await writeOpening(INPUT)).toBe(GOOD)
    /* It continues "Hi Name, ", so a capital W is lowered. */
    vi.stubGlobal('fetch', reply(JSON.stringify({ opening: GOOD.replace('we loved', 'We loved') })))
    expect(await writeOpening(INPUT)).toBe(GOOD)
  })
  it('returns null for a refused sentence, an empty one, and broken JSON', async () => {
    for (const c of [JSON.stringify({ opening: GOOD.replace('Yash', 'Salman') }), '{"opening":""}', 'nope']) {
      vi.stubGlobal('fetch', reply(c))
      expect(await writeOpening(INPUT)).toBeNull()
    }
  })
  it('a dead endpoint costs one call, not one per draft, and is asked again later', async () => {
    const dead = reply('', 402)
    vi.stubGlobal('fetch', dead)
    expect(await writeOpening(INPUT, 1000)).toBeNull()
    expect(await writeOpening(INPUT, 2000)).toBeNull()
    expect(dead).toHaveBeenCalledTimes(1)
    expect(calls).toMatchObject([{ ok: false }])
    vi.stubGlobal('fetch', reply(JSON.stringify({ opening: GOOD })))
    expect(await writeOpening(INPUT, 1000 + 11 * 60_000)).toBe(GOOD)
  })
  it('makes no call without a key', async () => {
    vi.stubEnv('DEEPSEEK_API_KEY', '')
    const f = reply('')
    vi.stubGlobal('fetch', f)
    expect(await writeOpening(INPUT)).toBeNull()
    expect(f).not.toHaveBeenCalled()
  })
})

import { MIN_NEEDLE_CHARS, distinctiveSlice } from './matching'

/**
 * PERSONALISED INTRODUCTIONS (Sudhanshu, 22 Dec: "more reply and conversion").
 *
 * The standard message may now carry four tokens, and nothing else:
 *
 *   {{name}}      the recipient's brand name — `usableBrandName`, so a raw handle is never
 *                 spoken. Empty when we do not have a real name.
 *   {{opening}}   one sentence written from the post itself, checked against it
 *                 (`postOpening.ts`); the plain line "we saw {{campaign}} and …" when there is
 *                 none that passes, and empty when there is no campaign.
 *   {{campaign}}  "your Toxic placement on 12 Dec" — or "your campaign on 12 Dec":
 *                 the newest paid post of the last 14 days that is clearly theirs and that no
 *                 message has told them about (`pickIntroductionPost`, compose.ts). Empty when there is none.
 *                 Never invented.
 *   {{page}}      the sending page's own name (`personaBrand`).
 *
 * and optional segments `[[ ... ]]`: a segment is DROPPED WHOLE when any token inside it is
 * empty, so the fallback reads naturally — "Hi {{name}},[[ saw {{campaign}} —]] We're …".
 *
 * WHERE THE TEXT LIVES: its own Setting rows, `introTemplate:<fleet>` and
 * `introTemplate:<fleet>:<page>` — NEVER the standard-message box. The hosted dashboard and
 * the sending Mac run older builds than the planner, and an older build renders the standard
 * box verbatim: a token there would reach a real person as literal braces. An older build
 * does not read these rows, so it goes on writing the plain message. Undo: delete the rows.
 *
 * PURE. Two consumers must agree on the grammar: the composer that RENDERS, and
 * `isStandardMessageBody`, which must still recognise a rendered introduction as one (H5
 * refuses an introduction to a company already talking to us, and the stale-introduction
 * sweep discards them). A personalised body is no longer equal to the template, so
 * recognition is by the template's LITERAL parts appearing, in order.
 */

export const INTRO_TEMPLATE_PREFIX = 'introTemplate:'

/** The Setting row for a fleet's personalised message, or one page's own wording in it. */
export function introTemplateKey(slug: string, page?: string | null): string {
  const base = `${INTRO_TEMPLATE_PREFIX}${slug.trim().toLowerCase()}`
  return page ? `${base}:${page.trim().toLowerCase()}` : base
}

/** The page's own wording if it has one, else the fleet's, else null (send the plain message). */
export function introTemplateFor(
  templates: ReadonlyMap<string, string>,
  slug: string,
  page: string,
): string | null {
  return templates.get(introTemplateKey(slug, page)) ?? templates.get(introTemplateKey(slug)) ?? null
}

export const INTRO_TOKENS = ['name', 'opening', 'campaign', 'page'] as const
export type IntroToken = (typeof INTRO_TOKENS)[number]
export type IntroValues = Partial<Record<IntroToken, string | null>>

const TOKEN_RE = /\{\{\s*([a-zA-Z]+)\s*\}\}/g
const SEGMENT_RE = /\[\[([\s\S]*?)\]\]/g

export function usesToken(body: string, token: IntroToken): boolean {
  return new RegExp(`\\{\\{\\s*${token}\\s*\\}\\}`).test(body)
}

/** Every brace/bracket problem in a template, or null. Unknown tokens are refused. */
export function introTemplateProblem(body: string): string | null {
  const known = new Set<string>(INTRO_TOKENS)
  for (const m of body.matchAll(TOKEN_RE)) {
    if (!known.has(m[1]!)) {
      return `{{${m[1]}}} is not something we can fill in. Only {{name}}, {{opening}}, {{campaign}} and {{page}} are allowed.`
    }
  }
  const withoutTokens = body.replace(TOKEN_RE, '')
  if (/\{|\}/.test(withoutTokens)) {
    return 'A stray brace — write tokens exactly as {{name}}, {{opening}}, {{campaign}} or {{page}}.'
  }
  const withoutSegments = withoutTokens.replace(SEGMENT_RE, (_m, inner: string) => {
    if (/\[\[|\]\]/.test(inner)) return '[[' // nested — flagged below
    return ''
  })
  if (/\[\[|\]\]/.test(withoutSegments)) {
    return 'Optional parts must be written as [[ ... ]], closed, and not nested.'
  }
  return null
}

function value(values: IntroValues, token: string): string {
  const v = (values as Record<string, string | null | undefined>)[token]
  return (v ?? '').trim()
}

/**
 * Render a template. Brackets are resolved first (a segment with any empty token goes),
 * then tokens are substituted. `split/join`, never `replace` with a string, because a `$`
 * in a brand name is a replacement pattern to `replace`.
 */
export function renderIntroduction(template: string, values: IntroValues): string {
  let out = template.trim().replace(SEGMENT_RE, (_m, inner: string) => {
    for (const m of inner.matchAll(TOKEN_RE)) {
      if (value(values, m[1]!) === '') return ''
    }
    return inner
  })
  out = out.replace(TOKEN_RE, (_m, name: string) => value(values, name))
  return tidy(out)
}

/** What an empty token leaves behind: "Hi ,We" → "Hi,We", doubled spaces, trailing blanks. */
function tidy(text: string): string {
  return text
    .replace(/[ \t]+([,.!?;:])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .split('\n')
    .map((l) => l.trimEnd())
    .join('\n')
    .trim()
}

/** May this text be saved? Null when it may. Checked at the SHORTEST rendering there is. */
export function checkIntroTemplate(template: string): string | null {
  const problem = introTemplateProblem(template)
  if (problem) return problem
  if (distinctiveSlice(renderIntroduction(template, {})) === null) {
    return (
      `Too short once the name, campaign and optional parts are left out: one line must stay over ` +
      `${MIN_NEEDLE_CHARS} characters, or every send is refused.`
    )
  }
  return null
}

/** Said when no written opening passes. True of any post `pickIntroductionPost` returns. */
export function plainOpening(campaign: string): string {
  return `we saw ${campaign} and would love to amplify it further.`
}

export const AGENCY = 'Digital Sukoon'

/** The network's size, in Sudhanshu's words (22 Dec). A claim about us: change it only when he does. */
export const NETWORK_LINE =
  'We have more than 100 pages and accounts with a total audience of over 400 million across Facebook, Instagram, YouTube and Snapchat.'

/** True of any text stating the network's size, whichever way the sentence opens. */
export function statesNetworkSize(text: string): boolean {
  return text.includes(NETWORK_LINE.slice('We '.length))
}

/**
 * The fleet's CURRENT message with a personal opening, our name, and the network's size after
 * its first sentence — the rest of their wording kept. Null when it does not open with "Hi,".
 */
export function personalise(current: string): string | null {
  const text = current.trim()
  const m = /^hi\s*,\s*/i.exec(text)
  if (!m) return null
  let rest = text.slice(m[0].length)
  let size = NETWORK_LINE
  if (!rest.includes(AGENCY)) {
    const named = rest.replace(/^(We[’']re|We are) (an?)\b/, `$1 ${AGENCY}, $2`)
    if (named !== rest) rest = named
    else size = NETWORK_LINE.replace(/^We/, `We are ${AGENCY}, and we`)
  }
  const first = /^[\s\S]*?[.!](?=\s)/.exec(rest)?.[0] ?? ''
  const full = statesNetworkSize(rest)
    ? rest
    : [first, size, rest.slice(first.length).trim()].filter((x) => x !== '').join(' ')
  return `Hi {{name}}, {{opening}} ${full}`
}

/**
 * The fleet's CURRENT follow-up with our name and the network's size after its first sentence,
 * so the post still comes first. The same text when it already says so; null when there is no
 * first sentence to put it after.
 */
export function introduceInFollowUp(current: string): string | null {
  const text = current.trim()
  if (statesNetworkSize(text)) return text
  const first = /^[\s\S]*?[.!](?=\s)/.exec(text)?.[0]
  if (!first) return null
  const size = text.includes(AGENCY) ? NETWORK_LINE : NETWORK_LINE.replace(/^We/, `We are ${AGENCY}, and we`)
  return `${first} ${size} ${text.slice(first.length).trim()}`
}

/**
 * The template's literal text, in order — what every rendering carries whatever the
 * recipient. Optional segments and tokens are removed; each remaining piece is trimmed so
 * the whitespace tidying above cannot break the match.
 */
export function literalParts(template: string): string[] {
  return template
    .trim()
    .replace(SEGMENT_RE, '\u0000')
    .replace(TOKEN_RE, '\u0000')
    .split('\u0000')
    .map((p) => tidy(p))
    .filter((p) => p.length > 0)
}

/** Was `body` rendered from `template`? Every literal part appears, in order. */
export function renderedFrom(body: string, template: string): boolean {
  const parts = literalParts(template)
  if (parts.length === 0) return false
  let at = 0
  for (const p of parts) {
    const i = body.indexOf(p, at)
    if (i < 0) return false
    at = i + p.length
  }
  return true
}

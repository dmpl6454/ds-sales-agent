import { cache } from 'react'
import { prisma } from './db'
import { REPLY_HALT_SCOPE_DEFAULT, REPLY_RESUME_HOURS_DEFAULT, parseReplyHaltScope, type ReplyHaltScope } from '@/outreach/replyHalt'
import { env } from './env'
import { fleetTemplateKey } from '@/outreach/fleetTemplate'
import { INTRO_TEMPLATE_PREFIX } from '@/outreach/introTokens'
import { FOLLOW_UP_DEFAULT_KEY, followUpTemplateKey } from '@/outreach/followUpTemplate'
import {
  FLEET_MAX_PER_DAY,
  FLEET_MAX_PER_HOUR,
  FLEET_MIN_GAP_MINUTES,
  MAX_SENDS_PER_TICK,
} from '@/outreach/pacing'

/**
 * Runtime-editable settings, stored in the Setting table so /settings can change
 * behaviour without a redeploy. Env provides the defaults.
 *
 * Cooldown lives here rather than only in env because it is the knob most likely
 * to be tuned after watching real replies — and tuning it should not require SSH.
 */

/**
 * The prefix every per-fleet template row carries. Derived from `fleetTemplateKey` itself
 * rather than spelled out, so the writer and the reader cannot drift apart — a second
 * spelling of this string would make saved copy invisible and every send to that fleet
 * refuse, which is the failure the whole module is about.
 */
const FLEET_TEMPLATE_PREFIX = fleetTemplateKey('')

/**
 * The prefix every NON-DEFAULT fleet's follow-up copy carries, derived from its own writer
 * for the reason above. Note it ends in a colon and `FOLLOW_UP_DEFAULT_KEY` does not, so
 * the default fleet's row can never be swept up by this scan.
 */
const FOLLOW_UP_PREFIX = followUpTemplateKey('')

export const SETTING_KEYS = {
  maxPerPairPerDay: 'maxPerPairPerDay',
  defaultCooldownDays: 'defaultCooldownDays',
  hookMaxAgeHours: 'hookMaxAgeHours',
  autopilotEnabled: 'autopilotEnabled',
  activeDevice: 'activeDevice',
  maxNewBrandTouchesPerDay: 'maxNewBrandTouchesPerDay',
  maxWaitingNewBrandDrafts: 'maxWaitingNewBrandDrafts',
  fleetMaxPerHour: 'fleetMaxPerHour',
  fleetMaxPerDay: 'fleetMaxPerDay',
  senderMaxPerDay: 'senderMaxPerDay',
  fleetMinGapMinutes: 'fleetMinGapMinutes',
  maxSendsPerTick: 'maxSendsPerTick',
  generateMessages: 'generateMessages',
  singleTemplate: 'singleTemplate',
  singleTemplateBody: 'singleTemplateBody',
  /** The DEFAULT fleet's follow-up copy. Unset means no follow-up is sent at all. */
  followUpBody: FOLLOW_UP_DEFAULT_KEY,
  /** Which conversations a reply halts: 'pair' (the page that got it) or 'target' (all). */
  replyHaltScope: 'replyHaltScope',
  tagsAsEvidence: 'tagsAsEvidence',
  publisherAsContext: 'publisherAsContext',
  replyResumeHours: 'replyResumeHours',
  crossPageGapHours: 'crossPageGapHours',
  /** A page with nothing new to say hands the recipient's turn to a page that never wrote. */
  passTurnWhenNothingNew: 'passTurnWhenNothingNew',
  passTurnOnlyAfterRead: 'passTurnOnlyAfterRead',
  /** Does the GATE hold an already-written draft on the one-message-per-paid-post rule. */
  materialAllowanceAtSend: 'materialAllowanceAtSend',
  recipientCheck: 'recipientCheck',
  officialMinFollowers: 'officialMinFollowers',
  celebrityMinFollowers: 'celebrityMinFollowers',
  /** May a sending Mac read Instagram's EMBED pages for the badge and a post's @mentions. OFF by default. */
  embedReads: 'embedReads',
  /** Which client asks those pages: 'node' or 'curl'. */
  embedTransport: 'embedTransport',
  /** The most embed pages one Mac asks in any sixty minutes. */
  embedMaxPerHour: 'embedMaxPerHour',
} as const

export interface RuntimeSettings {
  /**
   * ── THE ONE VOLUME RULE LEFT (2026-08-18, Tabish's instruction) ─────────
   *
   * At most this many DELIVERED messages from ONE account to ONE recipient per IST
   * day (5). Everything else that bounded volume — the cross-sender per-recipient
   * cap, the per-sender daily cap, the 7-day cooldown and sender-blind spacing, the
   * unanswered-touch cap, the fleet hourly allowance — was removed the same day on
   * his explicit instruction ("Remove all caps … rest unlimited"), with the ban-risk
   * of high identical-template volume stated to him plainly.
   */
  maxPerPairPerDay: number
  /**
   * Days a recipient is off-limits to our OTHER pages after one of them delivers.
   *
   * The sender-blind spacing window. Removed with the caps on the morning of 2026-08-18
   * and RESTORED that evening on Tabish's instruction, after three of our accounts
   * reached one recipient inside two days. It bounds how many of our pages one person
   * hears from, never how much the fleet sends.
   */
  defaultCooldownDays: number
  hookMaxAgeHours: number
  /**
   * THE switch. ONE SWITCH, 2026-08-08 — this comment used to read "a sender also needs its
   * own autoSendEnabled", and that per-account bit is no longer consulted by anything.
   * Autopilot on plus a usable session is the whole contract now; the only per-account gate
   * left is the cohort ladder, asked at delivery by `gate.ts`.
   */
  autopilotEnabled: boolean
  /**
   * The RAW fleet-wide switch, un-floored by this machine's env. `autopilotEnabled` above is
   * what THIS deployment may act on (env && row) and stays the enforcement value everywhere;
   * this one is what the fleet has chosen, and it exists for the DISPLAY: the hosted
   * dashboard (env floor false) was rendering "Autopilot is OFF" about a fleet that was
   * actively sending from the device (Tabish, 2026-09-02). A screen must report the fleet's
   * truth; only a dispatcher needs the machine's.
   */
  autopilotFleetWide: boolean
  /**
   * How many brands may be contacted for the FIRST time in one IST day.
   *
   * Separate from `SenderAccount.dailyCap` because they protect different things:
   * dailyCap protects the ACCOUNT (Instagram's per-sender spam heuristics), this protects
   * the PATTERN. Ten first-touches in an afternoon and ten across ten days are the same
   * volume and look nothing alike — the first is indistinguishable from a scraped list
   * being worked through.
   *
   * It exists because brand outreach is the first thing here that grows its own target
   * list: two channels today, then one more prospect for every paid post, forever.
   */
  maxNewBrandTouchesPerDay: number
  /**
   * How many first-touch brand drafts may WAIT at once. A DEPTH, not a daily rate.
   *
   * Separate from `maxNewBrandTouchesPerDay` since 2026-08-17. A draft reaches nobody, so a
   * daily cap on writing guards nothing a recipient sees — and while the two shared one
   * number, the delivery cap could never be reached, because creation was checked first and
   * stopped the queue growing before any of it went out.
   *
   * Generous on purpose: discovering two hundred companies should fill the queue and stop,
   * not stall drafting for a day. It is a runaway backstop for a planner that runs 96 times
   * a day, not a safety rule about strangers' inboxes — that one is the delivery cap.
   */
  maxWaitingNewBrandDrafts: number

  /**
   * ── FLEET PACING, Phase 5 ─────────────────────────────────────────────
   *
   * `fleetMaxPerHour` shapes WHEN messages go out. Nothing is refused by it — a draft it
   * declines stays READY with its Send button and the next hour takes it. At 3/hour
   * across the 10:00-21:00 window that is ~33/day of headroom against a measured need of
   * 11-14, so at today's volume it never binds; it exists so fourteen drafts cannot leave
   * inside one hour from fourteen different pages into one inbox.
   *
   * `fleetMaxPerDay` is a SYSTEM-WIDE CAP, and Tabish decided there is none — so it
   * defaults to unlimited and the number is his to set, not mine to choose. The mechanism
   * is built and wired because the alternative is needing a code change to stop the fleet.
   */
  fleetMaxPerHour: number
  fleetMaxPerDay: number
  /**
   * Messages ONE sending account may deliver per IST day (27 Nov 2026, Sudhanshu: "make it
   * 20 per profile"). Unlimited by default; a Setting row binds it. Protects each account,
   * where `fleetMaxPerDay` bounds the whole operation.
   */
  senderMaxPerDay: number
  /** Minimum minutes between two fleet sends. Stops serialised sends becoming a cluster. */
  fleetMinGapMinutes: number
  /** Sends per dispatcher tick. 1 means spacing is a property of the schedule. */
  maxSendsPerTick: number
  /**
   * Hours a reply pauses its target before automated messaging resumes on its own.
   * Tabish's decision, 2026-08-07, made after the risk was stated: no manual release —
   * a reply halts for a day, then outreach resumes. "Mark as handled" survives only as
   * an early release. The old behaviour (halt until a human acts) is one Setting row
   * away: any very large number.
   */
  replyResumeHours: number

  /**
   * Hours between DIFFERENT pages writing to ONE recipient.
   *
   * ── ZERO SINCE 2026-08-20, ON TABISH'S SECOND EXPLICIT INSTRUCTION ────────
   *
   * It shipped at 24 the night before as the one mitigation on the ring rule, and it
   * became the binding constraint immediately: MEASURED the next morning, 23 of 23
   * waiting drafts held by this gap alone until 13:29-15:32 IST, while the 7-day rule
   * it was protecting was firing for NOBODY (77 recipients had heard from exactly one
   * page). Tabish, seeing that: *"Remove this 24-hour inter-page gap … I told you
   * before and I am telling you this again, 7 day constraint only no other
   * limitation."*
   *
   * So the MECHANISM stays and the value is 0, exactly as `ACTIVE_FROM_HOUR`/
   * `ACTIVE_TO_HOUR` are both 0 for 24/7 sending: one number restores it, no schema
   * change, and `tests/cross-spacing.test.ts` keeps exercising it with an explicit
   * non-zero value so it stays enforceable if it is ever wanted back.
   *
   * WHAT THIS PERMITS, STATED PLAINLY AND RECORDED AS HIS CALL: all five pages may
   * reach one recipient within minutes of each other, near-identical template each
   * time, and then that recipient rests seven days. Nothing else spaces our pages
   * apart. This is the same ban-pattern trade as the caps removal (2026-08-18) and the
   * 24/7 window (2026-08-19), taken deliberately and for the third time.
   */
  crossPageGapHours: number
  /**
   * Followers at which an UNVERIFIED business account with an exactly-matching name may
   * be auto-accepted as the official page for a brand name (ig:find-official). Verified
   * accounts pass on the badge + name match instead. "Never guess a handle" was measured
   * (wrong 4/10, 3 of 4 wrong handles EXIST); this bar is identity, not existence.
   */
  officialMinFollowers: number
  /**
   * Followers at which an UNVERIFIED person tagged on a CAMPAIGN post is admitted as a
   * messageable target (campaignTalent). Verified people pass on the badge. Tabish,
   * 2026-08-19: message celebrities who are part of the paid campaign, when legitimate.
   */
  celebrityMinFollowers: number

  /**
   * ── PHASE 8: may a MODEL write the message body? ──────────────────────
   *
   * Defaults FALSE, so Phase 8 ships as a no-op: with it off, `composeForPair` behaves
   * byte-for-byte as it did before, taking a hand-written variant from the pool. Phase 3
   * shipped the same way and that is deliberate — a change to what a real prospect reads
   * should be switched on by a person, on a day they chose, not arrive with a deployment.
   *
   * The decision is not about money. Measured, generation is ~$0.0002/message and under
   * $10/year at 65x60. It is about a model writing the words in a DM to a real company,
   * where decision 3 has until now rested entirely on Tabish's own copy.
   *
   * When it IS on, a rejected or failed generation falls back to a hand-written variant.
   * There is no path where a body the gate refused gets sent anyway.
   */
  generateMessages: boolean

  /**
   * ── THE SINGLE TEMPLATE — NOW THE DEFAULT (2026-08-17, Tabish) ─────────
   *
   * *"The drafts sent today are undesired, no custom message is required whatsoever. Same
   * standard template message to be sent to them … The custom part must only be the target
   * name being mentioned."*
   *
   * Defaults TRUE since 2026-08-17. It was built in the simple-sender plan and left off for
   * Tabish to decide; he has decided. Turning it on knowingly reverses part of decision 3 —
   * Meta's written spam policy penalises REPETITION and merge-field templates do not count
   * as variation. **That risk is real and is stated rather than smoothed over:** at 1-2
   * messages a day it is small; at 65 accounts writing one template to overlapping
   * recipients it is the cross-account fingerprint decision 3 exists to prevent. Raise it
   * again before volume rises.
   *
   * When ON, every body is ONE template. Exactly two things vary: the recipient's name and
   * the sending page's name.
   *
   * THE OBSERVATION LINE WAS REMOVED IN THE SAME CHANGE. It named the paid post we saw, and
   * "the custom part must only be the target name" excludes it. Its docblock also claimed
   * that line was "what keeps the send guards working" — that was **false**, and measured
   * so: the hook line is matched by `ENVELOPE_PATTERNS` and can never be the needle, so the
   * guards never depended on it. What they actually depend on is the template having at
   * least two prose paragraphs, which `tests/single-template.test.ts` now asserts.
   *
   * With it OFF, composing behaves byte-for-byte as it did before the flag existed.
   */
  singleTemplate: boolean

  /**
   * The standard message's middle, editable from /settings since 2026-08-17 (Tabish asked
   * for a template editor). Null means the shipped copy in `compose.ts`
   * (`SINGLE_TEMPLATE_MIDDLE`) — so a fresh deployment behaves exactly as before, and
   * "reset to the standard message" is deleting one row rather than pasting text back.
   *
   * WRITTEN ONLY through `setSingleTemplateBody` in actions.ts, which refuses any text
   * that fails `checkTemplateBody` — the mechanical floor on this copy is that
   * `distinctiveSlice` must find a quotable line or EVERY send is refused, and a textarea
   * is exactly where a fatally short template would otherwise come from.
   */
  singleTemplateBody: string | null
  /**
   * THE SENDING MAC (2026-09-10): the one device name that does the fleet's work — sending,
   * the reply sweep, brand look-ups, detection failover. Every other Mac holds, whatever is
   * signed in there. `null` means NO Mac sends (fail closed), and the landing page says so.
   * See `src/outreach/activeDevice.ts`.
   */
  activeDevice: string | null

  /**
   * ── A SEPARATE STANDARD MESSAGE PER FLEET (2026-08-26, Tabish) ─────────
   *
   * *"a separate template message would be sent for the marketing and brand category …
   * keep it empty for now"*, with autopilot staying ON and a marketing sender about to be
   * connected.
   *
   * Keyed by category SLUG, holding only NON-default fleets. The default fleet's copy is
   * `singleTemplateBody` above and is never empty (it falls back to the shipped text), so
   * the two are deliberately not merged — see `fleetTemplate.ts` for why that asymmetry is
   * the whole safety content.
   *
   * AN ABSENT ENTRY MEANS NOBODY HAS WRITTEN THAT FLEET'S COPY, and `templateForRoute` then
   * REFUSES rather than falling back: a marketing-trade company must not receive the
   * entertainment network's pitch, and an empty body would refuse every send with no
   * sentence naming the cause. Blank rows are dropped here so a saved-then-cleared textarea
   * reads as "not written" rather than as an empty message.
   */
  fleetTemplateBodies: ReadonlyMap<string, string>

  /**
   * ── THE SECOND MESSAGE, AND WHY IT HAS NO SHIPPED DEFAULT (2026-09-01) ─────
   *
   * The DEFAULT fleet's FOLLOW-UP copy — what a page says to a company it has already
   * written to. `null` means nobody has written it, and unlike `singleTemplateBody` there
   * is nothing behind it: no follow-up copy means no follow-up is drafted and none is sent,
   * by name, at both the governor and the gate.
   *
   * That asymmetry is the whole safety content and is the thing most likely to be
   * "simplified" into a fallback. See `followUpTemplate.ts`: falling back to the FIRST-touch
   * template is the verbatim repeat Instagram silently drops (measured: touch 2 fails 83%),
   * and an empty body makes `distinctiveSlice` return null, which refuses every send in the
   * system naming no cause.
   *
   * WRITTEN ONLY through `setFollowUpBody` in actions.ts, which refuses any text failing
   * `checkFollowUpBody` — it must carry `{{post}}` exactly once and still leave a quotable
   * line after the post is named.
   */
  followUpBody: string | null
  /** Per-slug follow-up copy for NON-default fleets, keyed by category slug. */
  followUpBodies: ReadonlyMap<string, string>

  /**
   * PERSONALISED first messages (22 Dec, Sudhanshu), keyed by their whole Setting key —
   * `introTemplate:<fleet>` or `introTemplate:<fleet>:<page>`. Empty means every first
   * message is the plain standard one. See outreach/introTokens.ts.
   */
  introTemplates: ReadonlyMap<string, string>

  /**
   * WHOSE CONVERSATIONS A REPLY HALTS — `pair` since 2026-09-01, Tabish's instruction.
   *
   * *"Only the channel (sender) which has gotten the reply should halt for 7 days."* The
   * risk of the other pages continuing mid-conversation was put to him with the safer
   * variant beside it and he chose this; see `replyHalt.ts` for the paragraph he was shown.
   * `target` — the old fleet-wide halt — is one row away and the tests drive both.
   */
  replyHaltScope: ReplyHaltScope

  /**
   * ── TAGS AND CO-AUTHORS AS CLASSIFIER EVIDENCE — BUILT, MEASURED, OFF ──
   *
   * Defaults FALSE, and it is off because the harness said so, not because it is
   * unfinished. Turning it on is Tabish's decision and should be recorded as his.
   *
   * MEASURED 2026-08-13 with `pnpm ig:accuracy`, three runs on the same 77 posts:
   *
   *   | run                          | correct | recall | precision | false alarms |
   *   |------------------------------|---------|--------|-----------|--------------|
   *   | baseline, before any change  | 96%     | 100%   | 86%       | 3            |
   *   | new prompt, tags OFF         | 97%     | 100%   | 90%       | 2            |
   *   | new prompt, tags ON          | 95%     | 100%   | 83%       | 4            |
   *
   * RECALL NEVER MOVED — the one thing this project does not trade. What moved was
   * PRECISION, and it moved the WRONG WAY: 90% to 83% against the identical prompt, which
   * makes the tag INPUT the cause rather than the prompt edit. The mechanism is visible in
   * the model's own reasons for the two extra false alarms — *"American Eagle tagged"* and
   * *"co-authored by brand"*. That is the documented failure mode reproducing: treating
   * "@-tags the brand" as sufficient once cratered precision 85% to 71%, and it is smaller
   * here only because the prompt now explicitly forbids it.
   *
   * A false CAMPAIGN is not free. It becomes the hook of a real message to a real
   * prospect — "saw your X campaign" about something that was never a campaign — so this
   * failed the goal it was built for, which was to IMPROVE precision.
   *
   * ── WHY IT IS KEPT RATHER THAN DELETED ────────────────────────────────
   *
   * The measurement is on @madovermarketing_mom, the only channel with ground truth — and
   * `verdictSource` is `'rules'` on 79 of 79 of its posts, so THE MODEL NEVER RUNS THERE
   * IN PRODUCTION. The channels this input would actually affect are the semantic ones,
   * where tagging correlates with paid posts on two (@viralbhayani 21% of CAMPAIGN against
   * 6.9% of ORGANIC) and INVERTS on the third (@bollywoodchronicle 20% against 46.3%) —
   * and where there is no ground truth to measure any of it.
   *
   * So the honest position is: measured harm on a proxy, unmeasured effect where it would
   * run. Off is the conservative reading of that, and the code, the tests and the
   * `--tags` control on the harness stay so the question can be re-asked in one row rather
   * than re-implemented.
   *
   * With it OFF the user message is BYTE-IDENTICAL to what it was before any of this
   * existed, so nothing about classification changes — the same shipping shape as
   * `generateMessages` and `singleTemplate`.
   */
  tagsAsEvidence: boolean
  /** Tell the classifier whose feed a post is from. See detection/publisherContext.ts. */
  publisherAsContext: boolean
  /**
   * ── THE TURN PASSES PAST A PAGE WITH NOTHING NEW TO SAY (17 Nov 2026) ──
   *
   * ON. When rotation elects a page that has already written to a recipient, and there is no
   * new paid post for it to follow up on, the turn passes to a page in the ring that has never
   * written to them, which sends the standard introduction. Sudhanshu's decision, 17 Nov
   * ("build it, switched on"), with 73 introductions waiting and nothing else sending; Tabish
   * can switch it off with this one row. The rule, the measurement and the exposure are in
   * `TurnPass` (outreach/rotation.ts).
   */
  passTurnWhenNothingNew: boolean
  /**
   * ── …AND ONLY ONCE EVERY PAGE THAT WROTE HAS HAD ITS CONVERSATION READ SINCE (17 Nov 2026) ──
   *
   * ON. The pass trusts "no reply recorded", and from at least 27 Oct to 16 Nov the reply sweep
   * was nearly blind (500x232 Chrome windows), so for a message sent before then that record is
   * absence of data. A recipient is passed on only when every page that delivered to them has a
   * vouched read of its conversation (`replyCheckedAt`) after its own last message and after
   * `REPLY_READS_TRUSTED_SINCE` — rule 5 of `TurnPass`. The reply sweep reads four conversations
   * a run, so passes arrive as fast as those reads do rather than all at once. OFF passes on
   * our record of replies alone, accepting that an answer we never saw gets a second
   * introduction from another page.
   */
  passTurnOnlyAfterRead: boolean
  /**
   * ── THE ONE-MESSAGE-PER-PAID-POST RULE AT DELIVERY (4 Dec 2026, Sudhanshu) ──────────────────
   *
   * ON (default): `materialAllowance` holds a draft whose recipient has already had as many
   * messages from any page in the window as paid posts naming them. OFF: the GATE stops asking,
   * so drafts ALREADY WRITTEN are delivered — measured that day, 254 of @bollywoodchronicle's,
   * mostly to companies another page had written to. The PLANNER (governor) still asks, so no
   * new drafts are written past the allowance; this releases the existing queue only. Every
   * other stop still applies (replies, verified, pair cap, per-page cap, pace, window). Decided
   * by Sudhanshu after the risk was stated: companies that already heard from one of our pages
   * receive the same introduction from a second. Undo: delete the Setting row.
   */
  materialAllowanceAtSend: boolean
  /**
   * ON (Sudhanshu, 22 Dec): the planner writes only to a recipient who is PART of what a paid post
   * promotes, never one who merely appears on it. See outreach/recipientCheck.ts. Off under vitest,
   * where no test may reach the model; its own tests switch it on with the Setting row.
   */
  recipientCheck: boolean
  /**
   * ── MAY A SENDING MAC READ INSTAGRAM'S EMBED PAGES (26 Nov 2026) ─────────────────────────────
   *
   * OFF. With it off nothing asks an embed page and every path behaves exactly as before.
   *
   * ON, a Mac that may send (`SEND_ENABLED`; never the server, which is refused there and must not ask) reads
   * `/<handle>/embed/` for the verified badge when the anonymous feed refuses it, and `/p/<code>/embed/captioned/`
   * for the @mentions of a paid post that arrived through Meta's official read. Both are anonymous — no login, no
   * cookie — and both were measured answering the Mac Studio on 26 Nov (`scripts/embed-badge-probe.sh`).
   *
   * Switching it on is the operator's decision, to be recorded as theirs, because it changes two things: this
   * Mac's home address starts asking Instagram a few hundred public pages a day (bounded per pass, and a refusal
   * closes the door for 15-60 minutes), and the VERIFIED ONLY rule gets a second source for the badge. That
   * source is proven on two accounts whose answer we hold before it is believed about anyone else
   * (`embedDoor.ts`), and it never reads a badge off any object but the asked account's own (`embedParse.ts`).
   */
  embedReads: boolean
  /**
   * The client that asks: 'curl' is the one `embed-badge-probe.sh` used and Instagram answered on 26 Nov; 'node'
   * is `node:https`, a different client on the wire. A Setting rather than a constant so that if one stops being
   * answered the other is one row away, with no new Mac build.
   */
  embedTransport: 'node' | 'curl'
  /**
   * The most embed pages this Mac asks in any sixty minutes, whoever is asking (the post reader, the badge door,
   * official-page discovery, the twice-daily proof). 40 is CHOSEN, not measured: about 960 a day at the very
   * most, against the ~2,900 anonymous lookups a day that once got this home address throttled on a different
   * endpoint. When it is spent the door reports itself closed until the oldest request is an hour old, so every
   * caller's "this host was told to stop" branch ends its pass — a ceiling, not a queue. A whole number of 1 or
   * more; switching embed reads OFF is `embedReads`, not a zero here.
   */
  embedMaxPerHour: number
}

function defaults(): RuntimeSettings {
  return {
    maxPerPairPerDay: env.MAX_PER_PAIR_PER_DAY,
    defaultCooldownDays: env.DEFAULT_COOLDOWN_DAYS,
    hookMaxAgeHours: env.HOOK_MAX_AGE_HOURS,
    autopilotEnabled: env.AUTOPILOT_ENABLED,
    // With no DB row there is no fleet choice recorded; OFF, same default as the row read.
    autopilotFleetWide: false,
    // Unlimited since 2026-08-18 ("Remove all caps", Tabish). The queue-depth bound
    // below is what still bounds the draft backlog; delivered volume is bounded only
    // by the per-pair rule and the fleet minimum gap.
    maxNewBrandTouchesPerDay: Number.POSITIVE_INFINITY,
    maxWaitingNewBrandDrafts: 150,
    fleetMaxPerHour: FLEET_MAX_PER_HOUR,
    // Unlimited. Tabish's decision, not an oversight — see the interface comment.
    fleetMaxPerDay: FLEET_MAX_PER_DAY,
    senderMaxPerDay: Number.POSITIVE_INFINITY,
    fleetMinGapMinutes: FLEET_MIN_GAP_MINUTES,
    maxSendsPerTick: MAX_SENDS_PER_TICK,
    // OFF. A model writing the words is Tabish's decision, and `pnpm ig:generate` is how to
    // read real generated messages before making it.
    generateMessages: false,
    // OFF. One template for every recipient reverses decision 3, so switching it on is
    // Tabish's call — recorded as his when he makes it.
    singleTemplate: true,
    // Null = the shipped copy. A row exists only after somebody saves an edit.
    singleTemplateBody: null,
    activeDevice: null,
    // Empty until somebody writes a second fleet's copy — which REFUSES sends to that
    // fleet rather than falling back. See fleetTemplate.ts.
    fleetTemplateBodies: new Map<string, string>(),
    // NULL for every fleet, including the default: there is no shipped follow-up copy and
    // there must not be one. Until Tabish writes it, no follow-up is drafted or sent.
    followUpBody: null,
    followUpBodies: new Map<string, string>(),
    introTemplates: new Map<string, string>(),
    // PAIR-scoped since 2026-09-01, his instruction. See replyHalt.ts for the risk stated.
    replyHaltScope: REPLY_HALT_SCOPE_DEFAULT,
    // OFF, because the harness measured precision falling 90% -> 83% with it on while
    // recall held. See the interface comment for all three runs and why it is kept.
    tagsAsEvidence: false,
    publisherAsContext: false,
    // Seven days since 2026-08-19 (was 48h) — see replyHalt.ts for whose call and why.
    replyResumeHours: REPLY_RESUME_HOURS_DEFAULT,
    // ZERO — no inter-page gap. Tabish, 2026-08-20: "7 day constraint only no other
    // limitation." The mechanism is kept and is one number from being restored.
    crossPageGapHours: 0,
    // ON — Sudhanshu, 17 Nov. See the interface comment and `TurnPass`.
    passTurnWhenNothingNew: true,
    // ON — the pass waits for a read of every writing page's conversation. See the interface.
    passTurnOnlyAfterRead: true,
    // ON — Tabish's rule. OFF is Sudhanshu's 4 Dec decision, a Setting row. See the interface.
    materialAllowanceAtSend: true,
    recipientCheck: process.env.VITEST === undefined,
    officialMinFollowers: 100_000,
    celebrityMinFollowers: 500_000,
    // OFF — see the interface comment. Switching it on is the operator's call.
    embedReads: false,
    // The client that was MEASURED answering. `pnpm ig:embed-check` says whether 'node' is answered too.
    embedTransport: 'curl',
    embedMaxPerHour: 40,
  }
}

/**
 * Values that mean "no ceiling". Accepted so the cap can be removed from the dashboard
 * or with one row, WITHOUT a code change — which is exactly what was asked for.
 *
 * Represented as `Infinity` rather than `null` on purpose: every consumer already reads
 * a `number` and compares with `>=`, so `count >= Infinity` is false forever and no
 * guard, type or call site changes shape. A `null` would have made "unlimited" and
 * "somebody forgot to set this" the same value in eleven places.
 */
const UNLIMITED_WORDS = ['unlimited', 'none', 'off', 'no', 'infinity']

/**
 * Read a numeric setting, and REFUSE a value that is not a sane one.
 *
 * `env` range-checks every one of these (`intish(1, 1, 10)` and friends) and the Setting
 * row that OVERRIDES it was checked for nothing at all beyond `Number.isFinite` — so
 * `maxPerTargetPerDay = 1000`, `= -5` or `= 2.5` were all accepted silently, and the
 * validated env value they replaced never applied. Validation on the default and none on
 * the override is worse than no validation, because it reads as though the range is
 * enforced.
 *
 * NO UPPER CEILING is imposed. That is deliberate and it is Tabish's decision, not an
 * oversight: he considers a per-recipient cap of 1/day "laughingly low", so this function
 * clamps the SHAPE (a positive whole number, or an explicit "unlimited") and leaves the
 * magnitude to the operator. What it will not do is accept a shape it cannot mean, and
 * it never does so quietly.
 */
export function readNumericSetting(
  key: string,
  raw: string | undefined,
  fallback: number,
  opts: { allowUnlimited?: boolean } = {},
): number {
  if (raw === undefined) return fallback
  const trimmed = raw.trim()

  if (opts.allowUnlimited && UNLIMITED_WORDS.includes(trimmed.toLowerCase())) return Number.POSITIVE_INFINITY

  const n = Number(trimmed)
  const problem =
    trimmed === '' || !Number.isFinite(n)
      ? 'not a number'
      : !Number.isInteger(n)
        ? 'not a whole number'
        : n < 1
          ? 'below 1'
          : null

  if (problem === null) return n

  // LOUDLY. A setting silently reverting to its default is indistinguishable from the
  // setting having been applied, and this one governs how often a real person is DMed.
  console.warn(
    `[settings] ignoring ${key}="${raw}" — ${problem}. Using ${fallback}. ` +
      `Set a whole number of 1 or more${opts.allowUnlimited ? ', or "unlimited"' : ''}.`,
  )
  return fallback
}

/** For display: `Infinity` must never reach a screen as the word "Infinity". */
export function describeCap(n: number): string {
  return Number.isFinite(n) ? String(n) : 'unlimited'
}

/**
 * Request-cached, exactly like `visibleChannelIds` and `readCategoryMemberships` and for
 * the same measured reason: one render of `/` reaches this from half a dozen call sites
 * (the dispatcher status, the gate, spacing, the queue partition, the template box), each
 * paying a full `Setting` table read — and `/` crossed its query budget (161/160) the day
 * the queue's shape shifted. `cache` dedupes for the lifetime of ONE server render, which
 * is also the correct consistency: a page must not read the switch as ON in one panel and
 * OFF in another because a flip landed mid-render.
 *
 * OUTSIDE a request — the device agent, the scheduler, every CLI — each call gets its own
 * cache, i.e. a FRESH read every time, so the just-in-time `getSettings()` before the
 * SENDING claim (the 2026-08-19 autopilot-off fix) is untouched. And no action writes a
 * Setting and then re-reads it through this in the same request — checked at all four
 * `setSetting` call sites the day this was added.
 */
export const getSettings = cache(readSettings)

async function readSettings(): Promise<RuntimeSettings> {
  const rows = await prisma.setting.findMany()
  const map = new Map(rows.map((r) => [r.key, r.value]))
  const d = defaults()

  const num = (key: string, fallback: number, opts?: { allowUnlimited?: boolean }): number =>
    readNumericSetting(key, map.get(key), fallback, opts)
  const bool = (key: string, fallback: boolean): boolean => {
    const raw = map.get(key)
    if (raw === undefined) return fallback
    return ['1', 'true', 'yes', 'on'].includes(raw.toLowerCase())
  }

  return {
    // The one volume rule left (2026-08-18). Deliberately NOT allowUnlimited: this is
    // the single number Tabish chose to keep, and removing it should be a code change
    // someone reads, not a row someone writes.
    maxPerPairPerDay: num(SETTING_KEYS.maxPerPairPerDay, d.maxPerPairPerDay),
    defaultCooldownDays: num(SETTING_KEYS.defaultCooldownDays, d.defaultCooldownDays),
    hookMaxAgeHours: num(SETTING_KEYS.hookMaxAgeHours, d.hookMaxAgeHours),
    /**
     * Two different questions, deliberately not conflated:
     *
     *   AUTOPILOT_ENABLED (env)  — MAY this deployment send unattended?  Hard floor.
     *   the DB row               — IS it switched on right now?           Defaults OFF.
     *
     * The fallback here is a literal `false`, not `d.autopilotEnabled`. It used to be
     * the latter, and the consequence was found the moment the toggle appeared on
     * screen: flipping AUTOPILOT_ENABLED=true to *permit* autopilot also silently
     * *armed* it, and the dashboard read "Autopilot is ON" with nobody having
     * chosen that. Granting permission must never be the same act as switching on.
     */
    autopilotEnabled: d.autopilotEnabled && bool(SETTING_KEYS.autopilotEnabled, false),
    autopilotFleetWide: bool(SETTING_KEYS.autopilotEnabled, false),
    maxNewBrandTouchesPerDay: num(SETTING_KEYS.maxNewBrandTouchesPerDay, d.maxNewBrandTouchesPerDay, {
      allowUnlimited: true,
    }),
    maxWaitingNewBrandDrafts: num(SETTING_KEYS.maxWaitingNewBrandDrafts, d.maxWaitingNewBrandDrafts),
    generateMessages: bool(SETTING_KEYS.generateMessages, d.generateMessages),
    singleTemplate: bool(SETTING_KEYS.singleTemplate, d.singleTemplate),
    singleTemplateBody: (() => {
      const raw = map.get(SETTING_KEYS.singleTemplateBody)
      // Whitespace-only is treated as unset: an accidental save of nothing must fall back
      // to the shipped copy, never become an empty message body.
      return raw !== undefined && raw.trim().length > 0 ? raw : d.singleTemplateBody
    })(),
    activeDevice: (() => {
      const raw = map.get(SETTING_KEYS.activeDevice)
      // Blank means unset, and unset means NO Mac sends — never "whichever Mac happens to run".
      return raw !== undefined && raw.trim().length > 0 ? raw.trim() : d.activeDevice
    })(),
    /**
     * Every `templateBody:<slug>` row, blank ones dropped.
     *
     * Derived from the rows already in hand rather than read per fleet, so a THIRD fleet
     * costs one row and no code here — the same futureproofing `sameCategory`'s set
     * intersection buys. A blank row is dropped rather than kept as `''`, because "saved
     * nothing" and "never written" are the same fact and both must refuse.
     */
    fleetTemplateBodies: (() => {
      const out = new Map<string, string>()
      for (const [key, value] of map) {
        if (!key.startsWith(FLEET_TEMPLATE_PREFIX)) continue
        const slug = key.slice(FLEET_TEMPLATE_PREFIX.length).trim().toLowerCase()
        const body = value?.trim() ?? ''
        if (slug.length > 0 && body.length > 0) out.set(slug, body)
      }
      return out
    })(),
    /**
     * The DEFAULT fleet's follow-up copy. Whitespace-only is unset, for the reason the
     * standard message treats it so — except that here "unset" REFUSES rather than falling
     * back to shipped text, because there is none.
     */
    followUpBody: (() => {
      const raw = map.get(SETTING_KEYS.followUpBody)
      return raw !== undefined && raw.trim().length > 0 ? raw.trim() : d.followUpBody
    })(),
    introTemplates: new Map(
      [...map]
        .filter(([key, value]) => key.startsWith(INTRO_TEMPLATE_PREFIX) && (value?.trim() ?? '').length > 0)
        .map(([key, value]) => [key, value.trim()] as const),
    ),
    /** Every `followUpBody:<slug>` row, blank ones dropped. Mirrors `fleetTemplateBodies`. */
    followUpBodies: (() => {
      const out = new Map<string, string>()
      for (const [key, value] of map) {
        if (!key.startsWith(FOLLOW_UP_PREFIX)) continue
        const slug = key.slice(FOLLOW_UP_PREFIX.length).trim().toLowerCase()
        const body = value?.trim() ?? ''
        if (slug.length > 0 && body.length > 0) out.set(slug, body)
      }
      return out
    })(),
    replyHaltScope: parseReplyHaltScope(map.get(SETTING_KEYS.replyHaltScope)),
    tagsAsEvidence: bool(SETTING_KEYS.tagsAsEvidence, d.tagsAsEvidence),
    publisherAsContext: bool(SETTING_KEYS.publisherAsContext, d.publisherAsContext),
    passTurnWhenNothingNew: bool(SETTING_KEYS.passTurnWhenNothingNew, d.passTurnWhenNothingNew),
    passTurnOnlyAfterRead: bool(SETTING_KEYS.passTurnOnlyAfterRead, d.passTurnOnlyAfterRead),
    materialAllowanceAtSend: bool(SETTING_KEYS.materialAllowanceAtSend, d.materialAllowanceAtSend),
    recipientCheck: bool(SETTING_KEYS.recipientCheck, d.recipientCheck),
    /**
     * Both fleet ceilings accept "unlimited", and for opposite reasons.
     *
     * `fleetMaxPerDay` because its default IS unlimited and it must be settable back.
     * `fleetMaxPerHour` because pacing is a judgement about clustering, and an operator
     * draining a backlog deliberately should not need a code change — the send lock and
     * the minimum gap still serialise and space whatever it permits.
     */
    fleetMaxPerHour: num(SETTING_KEYS.fleetMaxPerHour, d.fleetMaxPerHour, { allowUnlimited: true }),
    fleetMaxPerDay: num(SETTING_KEYS.fleetMaxPerDay, d.fleetMaxPerDay, { allowUnlimited: true }),
    senderMaxPerDay: num(SETTING_KEYS.senderMaxPerDay, d.senderMaxPerDay, { allowUnlimited: true }),
    fleetMinGapMinutes: num(SETTING_KEYS.fleetMinGapMinutes, d.fleetMinGapMinutes),
    maxSendsPerTick: num(SETTING_KEYS.maxSendsPerTick, d.maxSendsPerTick),
    replyResumeHours: num(SETTING_KEYS.replyResumeHours, d.replyResumeHours),
    crossPageGapHours: num(SETTING_KEYS.crossPageGapHours, d.crossPageGapHours),
    officialMinFollowers: num(SETTING_KEYS.officialMinFollowers, d.officialMinFollowers),
    celebrityMinFollowers: num(SETTING_KEYS.celebrityMinFollowers, d.celebrityMinFollowers),
    embedReads: bool(SETTING_KEYS.embedReads, d.embedReads),
    // Anything but the two names is the default: a typo must not pick a client nobody chose.
    embedTransport: ((raw) => (raw === 'node' || raw === 'curl' ? raw : d.embedTransport))(map.get(SETTING_KEYS.embedTransport)?.trim()),
    embedMaxPerHour: num(SETTING_KEYS.embedMaxPerHour, d.embedMaxPerHour),
  }
}

export async function setSetting(key: string, value: string): Promise<void> {
  await prisma.setting.upsert({
    where: { key },
    update: { value },
    create: { key, value },
  })
}

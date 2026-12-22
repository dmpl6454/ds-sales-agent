import { DETECT_FEED_OK_KEY, DETECT_THROTTLED_KEY } from '@/detection/anonGate'
import { FEED_ANSWER_KEY_PREFIX, parseFeedAnswerRows, type FeedAnswerRow } from '@/detection/feedEvidence'
import cron, { type ScheduledTask } from 'node-cron'
import { prisma } from '@/lib/db'
import { env } from '@/lib/env'
import { log, describeError } from '@/lib/logger'
import { dailyReportConfigured, dailyReportPass, DAILY_REPORT_CRON } from '@/notify/dailyReport'
import { alertsConfigured, whatsappConfigured, emailConfigured, replyAlertPass, ALERT_INTERVAL_MINUTES } from '@/notify/replyAlerts'
import { istDateKey, istStamp, istDayStart, slotToCron, TIMEZONE } from '@/lib/time'
import { runSlot, withSlotLock } from './runSlot'
import { HEARTBEAT_KEY, HEARTBEAT_STALE_MS, machineId, parseSchedulerHeartbeat, readSchedulerHeartbeat, type SchedulerHeartbeat } from './heartbeat'
import { dispatchTick } from '@/outreach/dispatcher'
import { nameSearchPass } from '@/detection/nameSearch'
import { DISPATCH_INTERVAL_MINUTES, ACTIVE_FROM_HOUR, ACTIVE_TO_HOUR } from '@/outreach/pacing'
import { runDetection } from '@/detection/pipeline'
import { DETECT_INTERVAL_MINUTES, DETECT_LOOKBACK_HOURS } from '@/detection/cadence'
import { runOutreach } from '@/outreach/plan'
import { DISPATCH_OK_KEY, parseDispatchStamp, type DispatchStamp } from '@/outreach/dispatchHealth'
import { getSettings, SETTING_KEYS } from '@/lib/settings'

/**
 * The standing watch, extracted so it can run either as its own process
 * (`pnpm worker`) or inside the dashboard's process (`instrumentation.ts`).
 *
 * Why it can now run inside the dashboard: "autopilot" meant nothing without a
 * scheduler, and the scheduler was a second command nobody had run. The dashboard
 * cheerfully said messages would go out at 11:00 while no process existed to send
 * them. Truly hands-free means starting the app is enough.
 *
 * `noOverlap` matters: a slow scrape must not overlap the next slot and plan
 * outreach twice against the same state.
 *
 * Catch-up-on-boot exists because the most dangerous failure here is silent. If the
 * machine was asleep at 11:00, plain cron never fires and nobody notices — the
 * system looks healthy and does nothing.
 */

/**
 * The one startup line a host with `SEND_ENABLED=false` prints in place of a dispatcher schedule.
 * Exported so the test asserts the sentence the operator reads rather than a paraphrase of it.
 */
export const DISPATCHER_NOT_SCHEDULED_LINE =
  'dispatcher not scheduled — SEND_ENABLED=false on this host; drafts are delivered by the selected Mac'

const tasks: ScheduledTask[] = []
let started = false
let heartbeatTimer: ReturnType<typeof setInterval> | null = null

/**
 * The heartbeat's key, staleness bound, row shape, machine name and reader live in
 * `./heartbeat` since 2026-10-15 — a leaf, because `runSlot.ts` reads the beat as a witness
 * for a foreign slot-lock holder and cannot import this module (it imports `runSlot`).
 * Re-exported here so every existing importer keeps compiling; this file still WRITES the beat.
 */
export { HEARTBEAT_KEY, HEARTBEAT_STALE_MS, machineId, parseSchedulerHeartbeat, readSchedulerHeartbeat, type SchedulerHeartbeat }

const HEARTBEAT_INTERVAL_MS = 60_000

async function writeHeartbeat(host: SchedulerHeartbeat['host']): Promise<void> {
  const value = JSON.stringify({ pid: process.pid, host, at: new Date().toISOString(), machine: machineId() })
  await prisma.setting
    .upsert({ where: { key: HEARTBEAT_KEY }, update: { value }, create: { key: HEARTBEAT_KEY, value } })
    .catch(() => undefined) // a failed heartbeat must never take the scheduler down
}

/**
 * ── THE HEARTBEAT IS NOT PROOF THE WORK SUCCEEDED (2026-08-22) ────────────────────────
 *
 * The heartbeat is written by the LOOP, so it proves the process is alive and says nothing
 * about whether a pass SUCCEEDED. MEASURED: the Linode ran out of Postgres connections at
 * 14:15 IST and every 15-minute pass threw at the top level for 1h45m — `detection pass
 * threw`, `dispatcher tick threw`, `slot threw` — while this heartbeat stayed seconds
 * fresh throughout. The planner wrote no draft for 158 minutes, the fleet went silent, and
 * every screen looked healthy, because the device agent's per-draft hold reasons were all
 * individually true and nothing renders the drafts that never came into existence.
 *
 * So each pass now stamps its own LAST SUCCESS, and the dashboard alarms on the signature
 * that was invisible: a fresh heartbeat beside a stale success stamp. Liveness, success
 * and output are three different facts; these keys carry the second.
 *
 * ABSENCE NEVER ALARMS: a deployment that has not written the key yet (first quarter-hour
 * after this ships) reads as "not yet measured", not as a failure — absence of data must
 * not harden into a verdict, here least of all.
 */
export const PASS_OK_KEYS = { detect: 'detectLastOkAt', plan: 'planLastOkAt' } as const

/** Three consecutive 15-minute passes missed. One failure is a blip; three is the incident. */
export const PASS_STALE_MS = 45 * 60 * 1000

async function recordPassOk(kind: keyof typeof PASS_OK_KEYS): Promise<void> {
  const key = PASS_OK_KEYS[kind]
  const value = new Date().toISOString()
  await prisma.setting
    .upsert({ where: { key }, update: { value }, create: { key, value } })
    .catch(() => undefined) // like the heartbeat: recording success must never fail the pass
}

export interface PassHealth {
  detectOkAt: Date | null
  planOkAt: Date | null
  detectStale: boolean
  planStale: boolean
  /**
   * OUTPUT, not liveness: the last time a detection pass actually fetched a feed page.
   * `detectOkAt` only says the pass did not throw — on 4-7 Sept 2026 it stayed fresh for
   * three days while Instagram refused every read (see anonGate.ts). Null on a deployment
   * that has never written it, and null never alarms.
   */
  feedOkAt: Date | null
  feedStale: boolean
  /** Set while the detection host is in an anonymous-read cooldown; the dashboard says so. */
  throttledUntil: Date | null
  /**
   * The sending Mac's last COMPLETED tick (audit H11), read in this same query so the health
   * ladder pays nothing extra for it. Judged against the selected Mac by `assessDispatch`.
   */
  dispatchStamp: DispatchStamp | null
  /** When the sending-Mac selection was last written, so a stamp from an earlier selection is ignored. */
  activeDeviceSince: Date | null
  /**
   * WHAT INSTAGRAM ANSWERED, per host, newest first (src/detection/feedEvidence.ts). The cause the
   * landing page names when detection is blind — never inferred from `feedStale` alone. Empty on
   * a deployment whose hosts have not run this build yet, and empty is "no evidence", not a cause.
   */
  feedAnswers: FeedAnswerRow[]
  /**
   * The machine the scheduler heartbeat names — the host that runs the PRIMARY detection pass,
   * which the page calls "the server". Null when no beat is readable; the page then names hosts
   * by their own name rather than guessing which one is the server.
   */
  detectionHost: string | null
}

/** A detection pass every 15 minutes with nothing fetched for this long is blind, not quiet. */
export const FEED_STALE_MS = 60 * 60 * 1000

/** What the dashboard reads beside the heartbeat. Null timestamps never read as stale. */
export async function readPassHealth(now: Date = new Date()): Promise<PassHealth> {
  // ONE query: the exact keys, plus every host's feed-answer row by prefix — not a read per host.
  const rows = await prisma.setting.findMany({
    where: {
      OR: [
        {
          key: {
            in: [PASS_OK_KEYS.detect, PASS_OK_KEYS.plan, DETECT_FEED_OK_KEY, DETECT_THROTTLED_KEY, DISPATCH_OK_KEY, SETTING_KEYS.activeDevice, HEARTBEAT_KEY],
          },
        },
        { key: { startsWith: FEED_ANSWER_KEY_PREFIX } },
      ],
    },
  })
  const at = (key: string): Date | null => {
    const row = rows.find((r) => r.key === key)
    if (!row) return null
    const d = new Date(row.value)
    return Number.isNaN(d.getTime()) ? null : d
  }
  const detectOkAt = at(PASS_OK_KEYS.detect)
  const planOkAt = at(PASS_OK_KEYS.plan)
  const stale = (d: Date | null) => d !== null && now.getTime() - d.getTime() > PASS_STALE_MS
  const feedOkAt = at(DETECT_FEED_OK_KEY)
  const throttledRaw = at(DETECT_THROTTLED_KEY)
  return {
    detectOkAt,
    planOkAt,
    detectStale: stale(detectOkAt),
    planStale: stale(planOkAt),
    feedOkAt,
    feedStale: feedOkAt !== null && now.getTime() - feedOkAt.getTime() > FEED_STALE_MS,
    throttledUntil: throttledRaw !== null && throttledRaw.getTime() > now.getTime() ? throttledRaw : null,
    dispatchStamp: parseDispatchStamp(rows.find((r) => r.key === DISPATCH_OK_KEY)?.value),
    activeDeviceSince: rows.find((r) => r.key === SETTING_KEYS.activeDevice)?.updatedAt ?? null,
    feedAnswers: parseFeedAnswerRows(rows),
    detectionHost: detectionHostFrom(rows.find((r) => r.key === HEARTBEAT_KEY)?.value),
  }
}

/** The beat's `machine`, or null — an unreadable beat or one written before the field is no name. */
function detectionHostFrom(value: string | undefined): string | null {
  if (!value) return null
  const machine = parseSchedulerHeartbeat(value)?.machine
  return typeof machine === 'string' && machine.trim() ? machine.trim() : null
}

/**
 * What the dashboard reads. `null` when no scheduler has ever run.
 *
 * A DATABASE ERROR PROPAGATES, exactly as it did before the reader moved to `./heartbeat` —
 * `startScheduler` below reads this to refuse a SECOND scheduler, and "could not ask" must fail
 * the start (the worker exits 1 and pm2 retries; the dashboard logs the alarm and starts
 * nothing), never skip the guard. The first leaf returned null on an error and did exactly that
 * (reviewer majors 1 and 2, 2026-10-15); see `readSchedulerHeartbeat`.
 */
export async function readHeartbeat(): Promise<{ beat: SchedulerHeartbeat; fresh: boolean } | null> {
  // One parser (`./heartbeat`), two callers — this one adds the freshness the dashboard renders.
  const beat = await readSchedulerHeartbeat()
  if (!beat) return null
  return { beat, fresh: Date.now() - new Date(beat.at).getTime() < HEARTBEAT_STALE_MS }
}

/**
 * ── ONE SWITCH: DRAFTING FOLLOWS DETECTION, NOT THE SEND SLOTS ────────────────────────
 *
 * The body of the 15-minute detect task: read the feeds, then — when autopilot is on —
 * write drafts for whatever was found.
 *
 * Tabish, 2026-08-08: *"The moment autopilot is turned on there must be no more switches…
 * Automated mode must simply send the messages."* A paid post detected at 11:20 used to wait
 * for the 15:00 slot before anything was written about it, so the only reason a draft did not
 * exist was a schedule nobody had asked for. Detection already runs on its own fast clock
 * (Tabish, 2026-08-07); drafting had no separate argument for being slow, and a hook line is
 * age-bounded by `HOOK_MAX_AGE_HOURS`, so a slow draft can retire the very material it was
 * going to reference. Same lesson as the 166 unread cover frames: a feature that only happens
 * when someone runs a command is not running.
 *
 * SENDING IS UNTOUCHED, AND THAT WAS VERIFIED RATHER THAN ASSUMED. This writes READY rows
 * only. `plan.ts` has exactly ONE `.send()` call site and it is hardcoded to
 * `manualAssistSender`, which logs and returns `{ status: 'READY' }`; `browserSender` is
 * deliberately not imported there, and that file's own docblock says a second import of
 * anything that drives a browser is the thing to notice if it ever comes back. `dispatchTick`
 * on its own paced cron remains the single path to a recipient, re-asking every rule at
 * delivery through `gate.ts`. Putting a send path on a 15-minute clock would bypass active
 * hours, the fleet allowance, the minimum gap and the breaker all at once.
 *
 * Gated on the switch because drafting is the visible half of "autopilot is on": with it off,
 * the queue must not grow behind an operator's back.
 *
 * Cheap at 96 passes a day. `ensureFleetPairs` reads existing pairs and subtracts, returning
 * before any write when nothing is missing — three indexed SELECTs in the steady state — and
 * a pending attempt for a pair stops a second one being drafted.
 *
 * PLANNING TAKES THE SLOT LOCK, and that is the load-bearing detail of this change. `noOverlap`
 * is PER TASK, so it does nothing between this task and a slot — and the four slots sit on
 * minute 0, always a multiple of `DETECT_INTERVAL_MINUTES`, so the two collide FOUR TIMES A DAY
 * by construction. `runSlot`'s own docblock spells out the consequence: two concurrent
 * `runOutreach` calls both read `hasPendingAttempt: false` for one pair, both create an
 * attempt, and two DMs land on one prospect seconds apart. `hasPendingAttempt` is a
 * read-then-write and cannot close that alone. Holding the lock the slots already hold is what
 * makes a second planner safe, so `withSlotLock` is reused rather than reimplemented.
 *
 * A held lock is NOT a failure and is not logged as one — a slot running right now plans the
 * same drafts anyway.
 *
 * DETECTION'S RESULT SURVIVES A PLANNING FAILURE, which is why planning is caught separately
 * rather than sharing the outer `try`. A late draft is recoverable; a post that scrolls out of
 * the 48-deep feed window can never be re-scraped, so the two failures are not equivalent and
 * must not share a handler.
 *
 * Dependencies are injected so both directions are testable without standing up cron, a
 * browser or a database — the switch-off case is the one that would otherwise be asserted
 * only by reading the source.
 */
export async function detectThenDraft(
  deps: {
    detect?: typeof runDetection
    plan?: typeof runOutreach
    settings?: typeof getSettings
    lock?: typeof withSlotLock
    /** Injectable so the cadence tests stay hermetic — the default writes a Setting row. */
    recordOk?: typeof recordPassOk
    /** Finds the accounts of companies a paid post names only in words. Its own failure is its own. */
    names?: typeof nameSearchPass
  } = {},
): Promise<void> {
  const detect = deps.detect ?? runDetection
  const plan = deps.plan ?? runOutreach
  const settings = deps.settings ?? getSettings
  const lock = deps.lock ?? withSlotLock
  const recordOk = deps.recordOk ?? recordPassOk

  try {
    const d = await detect()
    await recordOk('detect')
    // Quiet on the ordinary case — 96 passes a day must not fill the log. `0 parsed`
    // is an alarm inside runDetection itself, which is where it belongs.
    if (d.newPosts > 0 || d.detected > 0) {
      // `servedBy` names the door each channel came through ({ anonymous, graph }) — the graph
      // count is 0 wherever the official read fallback is not configured (feedSource.ts).
      log.info('detection pass', { newPosts: d.newPosts, paid: d.detected, ...(d.servedBy ? { servedBy: d.servedBy } : {}) })
    }

    /**
     * ── THE AUTOPILOT GATE IS GONE FROM DRAFTING (2026-08-13, repair plan 4.1) ────────
     *
     * It read `if ((await settings()).autopilotEnabled)`, and autopilot is OFF, so this
     * branch had NEVER FIRED. MEASURED on the server's pm2 log: 23 detection passes to 1
     * outreach pass in the same window, and every waiting draft written at :30/:31 UTC —
     * the four IST slots. The 2026-08-11 note claiming drafting had joined the detect clock
     * described something that has never happened.
     *
     * The gate was wrong because `runSlot` calls `runOutreach()` UNCONDITIONALLY, so the
     * two paths disagreed about whether drafting needs autopilot, and the slot path is the
     * one that matches the product: *a draft with Autopilot off is the intended state* —
     * "prepared and waits for a click" is what every stop in this system promises. Gating
     * the fast path meant the promise held four times a day and the fast clock was decor.
     *
     * WHAT THIS DOES NOT CHANGE. Drafting writes rows and contacts nobody: `plan.ts` has
     * exactly one `.send()` call site, hardcoded to `manualAssistSender`, which logs and
     * returns `{ status: 'READY' }`. Delivery is still `dispatchTick` on its own paced
     * cron, inside active hours, under the fleet lock, re-asking every rule at `gate.ts`.
     *
     * WHAT BOUNDS THE QUEUE, which is the whole reason this could not ship alone. 4×/day
     * to 96×/day is a 24× increase in how often the planner runs, and the new-brand cap was
     * the only thing shaped to bound the result — it counted DELIVERED messages, of which
     * there have never been any, so it was inert and "2 a day" was really "2 a run". Both
     * halves land together: `checkNewBrandTouchCap` now also counts first touches WRITTEN
     * today (`brandTouchCounts.ts`), so the cap binds on creation. Per pair, a pending
     * attempt still blocks a second draft and `cooldownDays` still spaces follow-ups.
     *
     * And every draft is a frozen body with a decaying claim, which is not free even
     * unsent — `HOOK_STALE_SINCE_DRAFT` refuses one at the gate rather than sending a
     * stale recency claim. That makes a larger queue safer than it was this morning; it
     * does not make it free.
     */
    await lock('detect-draft', plan).then(
      /**
       * Stamped only when planning ACTUALLY RAN (2026-10-09). It used to be stamped on a lock-skip
       * too, on the reasoning that a held lock means a slot is planning. But a slot that is alive
       * and wedged (an unbounded await on a dropped tunnel) holds the lock forever, every 15-minute
       * run skips, and the stamp stayed fresh — so the "fresh heartbeat, no drafts" alarm this
       * stamp exists for could not fire in exactly that case. A normal slot finishes in minutes and
       * the next run stamps; the 45-minute threshold absorbs the skips in between.
       */
      (ran) => (ran === null ? undefined : recordOk('plan')),
      (e) => log.warn('outreach planning after detect failed', { error: String(e) }),
    )
    /* Last, so it can only ever use what detection left of Meta's allowance. */
    await (deps.names ?? nameSearchPass)().catch((e) => log.warn('name search failed', { error: describeError(e) }))
  } catch (err) {
    log.alarm('detection pass threw at top level', {
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

/**
 * Starts the scheduler. Safe to call more than once in a process.
 *
 * Refuses to start if another process is already beating. Two schedulers would run
 * every slot twice — and while detection is idempotent on shortcode and the governor
 * blocks a second pending attempt per pair, "mostly deduplicated" is not a property
 * worth relying on when the failure is a duplicate DM to a real prospect.
 */
export async function startScheduler(host: SchedulerHeartbeat['host']): Promise<boolean> {
  if (started) return true

  /**
   * Is another scheduler REALLY running?
   *
   * A fresh heartbeat is not enough, and trusting it alone broke hands-free
   * completely. Restarting the dashboard writes a heartbeat, and a `kill -9` gives
   * the old process no chance to clear it — so a restart inside the 3-minute
   * staleness window found its own corpse's heartbeat, declared "another scheduler
   * is already running", and declined. The dashboard then sat there with autopilot
   * ON and nothing scheduled, forever, because the refusal never retried.
   *
   * The pid is right there in the record, so ask the operating system instead of
   * inferring liveness from a timestamp. `process.kill(pid, 0)` sends no signal; it
   * throws only if no such process exists.
   *
   * ── AND A PID ONLY MEANS SOMETHING ON THE MACHINE THAT OWNS IT ────────────
   *
   * That check was written when the database was a SQLite file and every scheduler was
   * on one laptop; its own comment said "local-only by nature, which is exactly the case
   * this guard is for". Sharing a Postgres between the server and a laptop breaks the
   * premise: asking THIS kernel about the Linode's pid returns "no such process", which
   * reads as "it died without clearing its heartbeat" — and the guard against two
   * schedulers starts the second one itself.
   *
   * So liveness is only ASKED when the beat came from this machine. A beat from another
   * machine is judged on freshness alone, which is the conservative direction: it may
   * refuse to start when the other host has genuinely crashed, and the recovery is the
   * staleness window (3 minutes) rather than a duplicate slot firing. Refusing too long
   * is visible on the dashboard; running twice is not.
   */
  const existing = await readHeartbeat()
  if (existing && existing.beat.pid !== process.pid) {
    const sameMachine = (existing.beat.machine ?? null) === machineId()
    const otherAlive = (() => {
      if (!sameMachine) {
        // Cannot ask another host's kernel. Freshness is all there is, and a fresh beat
        // from elsewhere is treated as alive.
        return existing.fresh
      }
      try {
        process.kill(existing.beat.pid, 0)
        return true
      } catch {
        return false
      }
    })()

    if (existing.fresh && otherAlive) {
      log.warn('another scheduler is already running — not starting a second', {
        otherPid: existing.beat.pid,
        otherHost: existing.beat.host,
        lastBeat: existing.beat.at,
      })
      return false
    }
    if (existing.fresh && !otherAlive) {
      log.step('taking over from a scheduler that died without clearing its heartbeat', {
        deadPid: existing.beat.pid,
      })
    }
  }

  started = true
  log.info('scheduler starting', {
    host,
    slots: env.SLOTS.join(','),
    tz: TIMEZONE,
    dryRun: env.DRY_RUN,
    autopilot: env.AUTOPILOT_ENABLED,
    now: istStamp(),
  })
  if (env.DRY_RUN) {
    log.warn('DRY_RUN is ON — the pipeline runs fully but sends nothing. Set DRY_RUN=0 to go live.')
  }

  await writeHeartbeat(host)
  heartbeatTimer = setInterval(() => void writeHeartbeat(host), HEARTBEAT_INTERVAL_MS)
  heartbeatTimer.unref?.()

  await catchUpIfMissed()

  for (const slot of env.SLOTS) {
    const expression = slotToCron(slot)
    const task = cron.schedule(
      expression,
      async () => {
        try {
          await runSlot(slot)
        } catch (err) {
          log.alarm('slot threw at top level', { slot, error: err instanceof Error ? err.message : String(err) })
        }
      },
      { timezone: TIMEZONE, name: `slot-${slot}`, noOverlap: true },
    )
    /**
     * A slot the process slept through, recovered.
     *
     * `catchUpIfMissed` only runs at startup, so it covers "the machine was off at
     * 11:00" and nothing else. Closing a laptop lid does not restart the process — it
     * suspends it — so on wake there is no startup to catch up from.
     *
     * What node-cron does on its own is not enough either. It arms a `setTimeout`,
     * which macOS suspends with the process; on wake the timer fires late, and
     * `missedExecutionTolerance` (default **1000 ms**, and we do not override it)
     * decides whether "late" counts as a run. Anything slept through is far more than
     * a second late, so it is classified as missed and emitted here — and until this
     * handler existed, nothing was listening. The slot vanished with no log line, no
     * retry, and a dashboard still reporting autopilot ON.
     *
     * That is the exact failure the catch-up comment above calls the most dangerous
     * one: the system looks healthy and does nothing.
     *
     * The same staleness window applies as at startup, and for the same reason —
     * waking on Wednesday must not replay Monday's 11:00 slot. `noOverlap` on the
     * task keeps this from colliding with a slot that is already running.
     */
    task.on('execution:missed', (context) => {
      void (async () => {
        const missedAt = context.date
        const ageMinutes = Math.floor((Date.now() - missedAt.getTime()) / 60_000)

        if (env.CATCHUP_WINDOW_MINUTES <= 0) {
          log.warn('slot was missed and catch-up is disabled — nothing will run', { slot, ageMinutes })
          return
        }
        if (ageMinutes > env.CATCHUP_WINDOW_MINUTES) {
          log.warn('slot was missed but is too old to replay', {
            slot,
            ageMinutes,
            window: env.CATCHUP_WINDOW_MINUTES,
          })
          return
        }

        // Another process (or the startup catch-up) may already have run it.
        const already = await prisma.scrapeRun
          .findFirst({ where: { slot, startedAt: { gte: istDayStart(new Date()) } }, select: { id: true } })
          .catch(() => null)
        if (already) {
          log.step('slot was missed but has already run today — not replaying', { slot })
          return
        }

        log.warn('slot was missed while the process was suspended — running it now', { slot, ageMinutes })
        try {
          await runSlot(slot)
        } catch (err) {
          log.alarm('missed-slot replay threw', { slot, error: err instanceof Error ? err.message : String(err) })
        }
      })()
    })

    tasks.push(task)
    log.step('scheduled', { slot, cron: expression, next: task.getNextRun()?.toISOString() ?? 'unknown' })
  }

  /**
   * ── THE DISPATCHER, ON ITS OWN CADENCE ────────────────────────────────────
   *
   * Delivery used to happen only inside a slot, which made the slot's own duration the
   * spacing between sends: everything waiting went out back to back with a 45-180 s sleep
   * between, all of it inside the same hour. Measured volume (11-14 paid posts a day from
   * `@viralbhayani` alone) turns that into an hour of continuous browser driving landing in
   * one inbox from a dozen different pages — the recipient-side pattern the fleet design
   * exists to avoid, arriving as a side effect of a loop rather than as anyone's decision.
   *
   * So a tick every DISPATCH_INTERVAL_MINUTES sends at most `maxSendsPerTick` (default 1)
   * and returns. Spacing becomes a property of the schedule.
   *
   * IT LIVES IN THE SAME PROCESS AS THE SLOTS, and that is not incidental. "Autopilot is
   * ON" once meant nothing because the scheduler was a second command nobody had run —
   * a toggle promising behaviour with no process behind it. Putting the dispatcher
   * anywhere else would recreate exactly that, one layer down: slots firing, drafts
   * accumulating, and nothing on earth able to send one. Starting the app is enough, and
   * `readDispatchState` puts what the last tick did on screen so the claim is checkable.
   *
   * `noOverlap` because a tick drives a browser for ~40 s and a 15-minute interval must
   * never queue two. The fleet-wide send lock covers cross-process overlap; this covers
   * this task overlapping itself.
   *
   * ── A HOST THAT CANNOT SEND DOES NOT SCHEDULE ONE (Stage 1.4, 2026-10-15) ──────────
   *
   * The Linode runs this scheduler with `SEND_ENABLED=false` by design, and until now the
   * cron above was registered there anyway. Every 15 minutes, forever, a tick on that host
   * read the settings twice, asked which Mac was selected, was told "not you" and logged
   * *"this Mac is not the selected sending Mac — holding everything"* — about a datacenter
   * that is not a Mac and can never be one. Wasted queries, and a log line that read like a
   * standby waiting its turn on the one host whose answer is never. The floor inside
   * `withSendLock` is what makes hosting safe and it STAYS where it is; this is an earlier,
   * cheaper courtesy in front of it, so a refusal is decided once at startup instead of
   * re-derived 96 times a day.
   *
   * Only the dispatch cron is conditional. The slots, detection and detect-then-draft are
   * exactly what the server is FOR and are scheduled either way; drafts it writes are
   * delivered by the selected Mac's own device agent, which polls on its own clock and never
   * needed this task. `env` is parsed once per process, so "not scheduled" cannot go stale
   * under a running scheduler.
   */
  if (env.SEND_ENABLED) {
    const dispatchExpression = `*/${DISPATCH_INTERVAL_MINUTES} * * * *`
    const dispatchTask = cron.schedule(
      dispatchExpression,
      async () => {
        try {
          await dispatchTick('cron')
        } catch (err) {
          log.alarm('dispatcher tick threw at top level', {
            error: err instanceof Error ? err.message : String(err),
          })
        }
      },
      { timezone: TIMEZONE, name: 'dispatch', noOverlap: true },
    )
    tasks.push(dispatchTask)
    log.step('scheduled', {
      dispatcher: `every ${DISPATCH_INTERVAL_MINUTES} minutes`,
      cron: dispatchExpression,
      activeHours: `${ACTIVE_FROM_HOUR}:00-${ACTIVE_TO_HOUR}:00 IST`,
      next: dispatchTask.getNextRun()?.toISOString() ?? 'unknown',
    })
  } else {
    log.info(DISPATCHER_NOT_SCHEDULED_LINE)
  }

  /**
   * ── DETECTION HAS ITS OWN CLOCK ────────────────────────────────────────────
   *
   * Tabish, 2026-08-07: *"the schedule is for sending messages, not for detecting paid
   * posts, paid posts must be detected as fast as possible."* Detection was stage 1 of
   * `runSlot`, so it inherited the four send times — and the 20:00 -> 11:00 gap left
   * posts undetected for FIFTEEN HOURS (~20 of them a night, measured).
   *
   * Reading a public feed anonymously (decision 4: no session, ever) cannot spam anyone,
   * so nothing about DM safety argues for pacing it. See src/detection/cadence.ts for the
   * request-rate measurement behind the interval.
   *
   * `noOverlap` because a pass takes seconds and pages with a 700ms delay; two overlapping
   * passes would double the request rate against the endpoint this is careful with.
   *
   * The SLOTS still run detection first, unchanged — a slot must not plan outreach against
   * a stale corpus, and this task is not a substitute for that ordering.
   */
  const detectExpression = `*/${DETECT_INTERVAL_MINUTES} * * * *`
  /**
   * Wrapped, NOT passed bare. node-cron calls its task with a `TaskContext`, which would land
   * in `detectThenDraft`'s injectable `deps` parameter and silently replace `detect`, `plan`
   * and `settings` with undefined-or-worse from an object this code does not control. Caught
   * by the compiler; kept as a lambda so a future signature change cannot reintroduce it.
   */
  const detectTask = cron.schedule(detectExpression, () => detectThenDraft(),
    { timezone: TIMEZONE, name: 'detect', noOverlap: true },
  )
  tasks.push(detectTask)
  log.step('scheduled', {
    detection: `every ${DETECT_INTERVAL_MINUTES} minutes`,
    cron: detectExpression,
    lookbackHours: DETECT_LOOKBACK_HOURS,
    // Named here because this task no longer only detects. A log line claiming
    // "detection" alone would hide the drafting from anyone reading the boot output.
    thenDrafts: 'when autopilot is on',
    next: detectTask.getNextRun()?.toISOString() ?? 'unknown',
  })

  /* WhatsApp alerts for Instagram replies (10 Dec 2026). Scheduled only where configured —
     the server — so a Mac without the keys never asks. */
  if (alertsConfigured()) {
    const alertTask = cron.schedule(
      `*/${ALERT_INTERVAL_MINUTES} * * * *`,
      () => {
        void replyAlertPass().catch((err) => log.error('reply alert pass failed', { error: describeError(err) }))
      },
      { timezone: TIMEZONE, name: 'reply-alerts', noOverlap: true },
    )
    tasks.push(alertTask)
    log.step('scheduled', { replyAlerts: `every ${ALERT_INTERVAL_MINUTES} minutes`, whatsapp: whatsappConfigured(), email: emailConfigured() })
  }

  /* The daily report (22 Dec 2026): 23:05 IST, after the sending window closes. */
  if (dailyReportConfigured()) {
    const reportTask = cron.schedule(
      DAILY_REPORT_CRON,
      () => {
        void dailyReportPass().catch((err) => log.error('daily report pass failed', { error: describeError(err) }))
      },
      { timezone: TIMEZONE, name: 'daily-report', noOverlap: true },
    )
    tasks.push(reportTask)
    log.step('scheduled', { dailyReport: '23:05 IST' })
  }

  log.info(
    `watching ${env.SLOTS.length} slots daily, detecting every ${DETECT_INTERVAL_MINUTES} minutes, ` +
      // Says what is true of THIS host: a line promising delivery every 15 minutes on a host that
      // scheduled no dispatcher is the claim-with-nothing-behind-it this file keeps recording.
      (env.SEND_ENABLED
        ? `delivering every ${DISPATCH_INTERVAL_MINUTES} minutes`
        : 'not delivering from this host (SEND_ENABLED=false — the selected Mac delivers)'),
  )
  return true
}

export async function stopScheduler(): Promise<void> {
  if (heartbeatTimer) clearInterval(heartbeatTimer)
  heartbeatTimer = null
  await Promise.allSettled(tasks.map((t) => t.stop()))
  tasks.length = 0
  started = false
  await cron.shutdown(10_000).catch(() => undefined)
}

/**
 * If the newest slot that should already have run today has no ScrapeRun, and it was
 * missed recently enough to still be worth running, run it now. The window stops us
 * replaying Monday's 11:00 slot on Wednesday.
 */
async function catchUpIfMissed(): Promise<void> {
  if (env.CATCHUP_WINDOW_MINUTES <= 0) return

  const now = new Date()
  const dayStart = istDayStart(now)
  const minutesSinceMidnight = Math.floor((now.getTime() - dayStart.getTime()) / 60_000)

  const due = env.SLOTS.map((slot) => {
    const [hh, mm] = slot.split(':').map(Number)
    return { slot, minutes: hh! * 60 + mm! }
  })
    .filter((s) => s.minutes <= minutesSinceMidnight)
    .sort((a, b) => b.minutes - a.minutes)

  const mostRecent = due[0]
  if (!mostRecent) {
    log.step('catch-up: no slots due yet today', { istDate: istDateKey(now) })
    return
  }

  const ageMinutes = minutesSinceMidnight - mostRecent.minutes
  if (ageMinutes > env.CATCHUP_WINDOW_MINUTES) {
    log.step('catch-up: most recent slot is too old to replay', {
      slot: mostRecent.slot,
      ageMinutes,
      window: env.CATCHUP_WINDOW_MINUTES,
    })
    return
  }

  const already = await prisma.scrapeRun.findFirst({
    where: { slot: mostRecent.slot, startedAt: { gte: dayStart } },
    select: { id: true },
  })
  if (already) {
    log.step('catch-up: most recent slot already ran', { slot: mostRecent.slot })
    return
  }

  log.warn('catch-up: slot was missed while the process was down — running it now', {
    slot: mostRecent.slot,
    ageMinutes,
  })
  await runSlot(mostRecent.slot)
}

/** Next scheduled fire time across all slots, for the dashboard. */
export function nextRunAt(): Date | null {
  const times = tasks.map((t) => t.getNextRun()).filter((d): d is Date => d instanceof Date)
  return times.length > 0 ? new Date(Math.min(...times.map((d) => d.getTime()))) : null
}

// Move @bollywoodchronicle's waiting FIRST messages to a page that has never written to that company
// (6 Dec 2026, Sudhanshu: "balance this out with all 5 accounts"). Look-only by default; 'run' moves.
// Needs the planner guard of 0fefe9b on the box first (no second introduction from rotation).
// Run on the box:  node scripts/balance-pages.js [run]
const { createRequire } = require('module')
const req = createRequire('/opt/ds-sales-agent/package.json')
req('dotenv').config({ path: '/opt/ds-sales-agent/.env', quiet: true })
const { Client } = req('pg')
const RUN = process.argv[2] === 'run'
;(async () => {
  const db = new Client({ connectionString: process.env.DATABASE_URL })
  await db.connect()
  await db.query('BEGIN')
  const drafts = (await db.query(`
    SELECT a.id, a."targetId", t.handle AS target, t.kind
    FROM "OutreachAttempt" a
    JOIN "SenderAccount" s ON s.id = a."senderId"
    JOIN "TargetAccount" t ON t.id = a."targetId"
    WHERE s.handle = 'bollywoodchronicle' AND a.status = 'READY' AND a."touchNumber" = 1 AND t."optedOut" = false
    ORDER BY a."queuedAt" FOR UPDATE OF a`)).rows
  // pages that may take a draft: an existing route to that recipient with NO attempt of any kind on it
  const cands = (await db.query(`
    SELECT p.id AS "pairId", p."targetId", s.id AS "senderId", s.handle
    FROM "OutreachPair" p JOIN "SenderAccount" s ON s.id = p."senderId"
    WHERE s.handle <> 'bollywoodchronicle' AND s."fleetMember" AND s.status = 'ACTIVE'
      AND p."targetId" = ANY($1)
      AND NOT EXISTS (SELECT 1 FROM "OutreachAttempt" x WHERE x."pairId" = p.id)
      AND NOT EXISTS (SELECT 1 FROM "OutreachAttempt" y WHERE y."targetId" = p."targetId"
                        AND y."senderId" = s.id)`, [drafts.map((d) => d.targetId)])).rows
  // balance: start each page at what it already has waiting
  const load = new Map()
  for (const r of (await db.query(`SELECT s.handle, count(a.id)::int n FROM "SenderAccount" s
      LEFT JOIN "OutreachAttempt" a ON a."senderId" = s.id AND a.status = 'READY'
      WHERE s."fleetMember" AND s.handle <> 'bollywoodchronicle' GROUP BY s.handle`)).rows) load.set(r.handle, r.n)
  const variantFor = new Map()
  const moves = []
  for (const d of drafts) {
    const options = cands.filter((c) => c.targetId === d.targetId)
    if (options.length === 0) continue
    options.sort((x, y) => (load.get(x.handle) ?? 0) - (load.get(y.handle) ?? 0) || (x.handle < y.handle ? -1 : 1))
    const pick = options[0]
    const kind = d.kind === 'BRAND' ? 'BRAND' : 'CHANNEL'
    const vk = pick.senderId + kind
    if (!variantFor.has(vk)) {
      const v = (await db.query(`SELECT id FROM "MessageVariant" WHERE "senderId" = $1 AND "targetKind" = $2 AND enabled
                                 ORDER BY "lastUsedAt" NULLS FIRST LIMIT 1`, [pick.senderId, kind])).rows[0]
      variantFor.set(vk, v ? v.id : null)
    }
    const variantId = variantFor.get(vk)
    if (!variantId) continue
    load.set(pick.handle, (load.get(pick.handle) ?? 0) + 1)
    moves.push({ ...d, to: pick, variantId })
  }
  const per = {}
  for (const m of moves) per[m.to.handle] = (per[m.to.handle] ?? 0) + 1
  console.log(`chronicle first-message drafts waiting: ${drafts.length}`)
  console.log(`can move to a page that has NEVER written to that company: ${moves.length}`)
  console.table(per)
  for (const m of moves.slice(0, 15)) console.log(`  @${m.target}  ->  @${m.to.handle}`)
  if (!RUN) { await db.query('ROLLBACK'); console.log('\nLOOK ONLY — nothing changed. Re-run with: node /tmp/move.js run   (or scripts/balance-pages.js run)'); return db.end() }
  let moved = 0
  for (const m of moves) {
    const r = await db.query(`UPDATE "OutreachAttempt" SET "pairId"=$2, "senderId"=$3, "variantId"=$4, attempts=0
                              WHERE id=$1 AND status='READY'`, [m.id, m.to.pairId, m.to.senderId, m.variantId])
    if (r.rowCount !== 1) continue
    moved += 1
    await db.query(`INSERT INTO "AuditLog"(id, actor, action, entity, detail, at) VALUES ($1,'cli:Sudhanshu','attempt.moved',$2,$3, now() at time zone 'utc')`,
      ['mv' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10), 'OutreachAttempt:' + m.id,
       `first message moved @bollywoodchronicle -> @${m.to.handle} to balance the pages (that page never wrote to @${m.target})`])
  }
  await db.query('COMMIT')
  console.log(`\nmoved: ${moved}`)
  await db.end()
})().catch((e) => { console.error('STOPPED:', e.message); process.exit(1) })

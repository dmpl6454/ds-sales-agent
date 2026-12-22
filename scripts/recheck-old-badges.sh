#!/usr/bin/env bash
# recheck-old-badges.sh — run on the box, as root.
#   bash recheck-old-badges.sh          show what would be asked again; changes nothing
#   bash recheck-old-badges.sh --run    clear those answers, so the Mac asks again
#
# WHY (22 Dec 2026). Until 23 Aug the badge reader took a page's identity from its newest post, which on a joint post
# is SOMEBODY ELSE — name and blue tick both. `ig:reverify-identity` repaired the companies already on our list; the
# refusals in "BrandLookup" were never re-read, and a stored "no blue tick" is final. Seen: @shankar.mahadevan (the
# singer) refused under the name "Mandatai Mhatre".
#
# It clears the badge, name and follower count of refusals last written before 25 Aug, for accounts that a paid post of
# the last 30 days names and that are not on our list (retired ones included, so nobody retired comes back). It admits
# nobody: a cleared badge is "not checked", which is refused too, until the Mac reads the tick itself. The name goes as
# well because the badge door keeps a stored name over the one it has just read.
set -euo pipefail
MODE="${1:-look}"
case "$MODE" in look|--run) ;; *) echo "-- STOPPED: unknown option '$MODE' — use nothing, or --run"; exit 2 ;; esac
PSQL="${DS_PSQL:-sudo -u postgres psql -X -q -d ds_sales_agent}"
q() { $PSQL -v ON_ERROR_STOP=1 -P pager=off -A -t -c "SET statement_timeout = '60s'" -c "$1"; }

OLD="old AS MATERIALIZED (
  SELECT b.handle, b.\"displayName\" AS name FROM \"BrandLookup\" b
  WHERE b.\"isVerified\" IS FALSE AND b.\"updatedAt\" < timestamp '2026-08-25'
    AND b.kind IN ('PERSON','UNRESOLVED','MISSING','UNKNOWN')
    AND NOT EXISTS (SELECT 1 FROM \"TargetAccount\" t WHERE lower(t.handle) = lower(b.handle))
    AND NOT EXISTS (SELECT 1 FROM \"SenderAccount\" s WHERE lower(s.handle) = lower(b.handle))
    AND b.handle IN (
      SELECT lower(x.h) FROM \"DetectedCampaign\" c
      CROSS JOIN LATERAL jsonb_array_elements_text(coalesce(nullif(c.\"taggedAccounts\", ''), '[]')::jsonb) AS x(h)
      WHERE c.verdict = 'CAMPAIGN' AND c.\"postedAt\" >= (now() AT TIME ZONE 'UTC') - interval '30 days'))"

if [[ "$MODE" == look ]]; then
  echo "Old refusals to ask again: $(q "WITH $OLD SELECT count(*) FROM old;")"
  q "WITH $OLD SELECT string_agg('@' || handle || coalesce(' (' || left(name, 28) || ')', ''), '  ' ORDER BY handle)
     FROM (SELECT * FROM old ORDER BY handle LIMIT 40) z;" | fold -s -w 140
  echo "Is @shankar.mahadevan one of them: $(q "WITH $OLD SELECT CASE WHEN EXISTS (SELECT 1 FROM old WHERE handle = 'shankar.mahadevan') THEN 'yes' ELSE 'no — last written ' || coalesce((SELECT to_char(\"updatedAt\", 'DD Mon YYYY') FROM \"BrandLookup\" WHERE handle = 'shankar.mahadevan'), 'never') END;")"
  echo "Nothing was changed. Add --run to clear them."
else
  echo "Cleared: $(q "WITH $OLD, done AS (
    UPDATE \"BrandLookup\" b SET \"isVerified\" = NULL, \"displayName\" = NULL, followers = NULL, \"updatedAt\" = (now() AT TIME ZONE 'UTC')
    FROM old WHERE b.handle = old.handle AND b.\"isVerified\" IS FALSE RETURNING b.handle),
    note AS (INSERT INTO \"AuditLog\" (id, actor, action, entity, detail)
      SELECT gen_random_uuid()::text, 'console:root', 'brand.badge-recheck', 'BrandLookup:' || d.handle,
        'refused before 25 Aug on an identity that may have been a collaborator''s (stored name ' || coalesce(old.name, 'none') || '); badge cleared so it is read again'
      FROM done d JOIN old USING (handle) RETURNING 1)
    SELECT count(*) FROM note;") accounts. The Mac asks about them over the next hours, newest paid posts first."
fi

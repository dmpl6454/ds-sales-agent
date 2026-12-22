#!/usr/bin/env bash
# company-funnel.sh — READ-ONLY. Run on the box, as root. Where the companies named on paid posts are lost, last 7 days:
#   1. paid posts, and how many name an account    2. what became of each named account, step by step
#   3. the newest accounts refused for having no blue tick (are they real companies?)
#   4. how often the planner ran today, and its longest gaps
# Asked 22 Dec 2026: 49-121 paid posts found a day, 6-12 companies added. Every statement runs in BEGIN READ ONLY.
set -euo pipefail
PSQL="${DS_PSQL:-sudo -u postgres psql -X -q -d ds_sales_agent}"
LOG="${DS_WORKER_LOG:-/root/.pm2/logs/ds-sales-worker-out.log}"
SINCE="(now() AT TIME ZONE 'UTC') - interval '7 days'"
run() { printf 'BEGIN READ ONLY; SET LOCAL jit = off; SET LOCAL statement_timeout = %s; %s COMMIT;\n' "'60s'" "$1" | $PSQL -v ON_ERROR_STOP=1 -P footer=off -P pager=off; }

POSTS="posts AS MATERIALIZED (
  SELECT id, \"postedAt\" AS at, coalesce(nullif(\"taggedAccounts\", ''), '[]')::jsonb AS tags,
    position('\"embedReadAt\"' in coalesce(\"rawPayload\", '')) > 0 AS page_read
  FROM \"DetectedCampaign\" WHERE verdict = 'CAMPAIGN' AND \"postedAt\" >= $SINCE),
own AS (SELECT lower(handle) AS h FROM \"SenderAccount\" UNION SELECT lower(handle) FROM \"TargetAccount\" WHERE role = 'WATCH'),
named AS MATERIALIZED (
  SELECT lower(t.h) AS h, count(DISTINCT p.id) AS posts, max(p.at) AS newest
  FROM posts p CROSS JOIN LATERAL jsonb_array_elements_text(p.tags) AS t(h)
  WHERE lower(t.h) NOT IN (SELECT h FROM own) GROUP BY 1),
fate AS MATERIALIZED (
  SELECT n.*, b.\"displayName\" AS name, CASE
    WHEN t.id IS NOT NULL AND t.\"optedOut\" THEN '5 blocked by us'
    WHEN t.id IS NOT NULL AND t.\"createdAt\" >= $SINCE THEN '1 added this week'
    WHEN t.id IS NOT NULL THEN '2 already on our list'
    WHEN b.\"isVerified\" IS FALSE THEN '3 refused: no blue tick'
    WHEN b.\"isVerified\" IS TRUE THEN '6 has a blue tick but was not added'
    ELSE '4 blue tick not checked yet' END AS what
  FROM named n LEFT JOIN \"TargetAccount\" t ON lower(t.handle) = n.h LEFT JOIN \"BrandLookup\" b ON b.handle = n.h)"

echo "== 1. Paid posts of the last 7 days =="
run "WITH $POSTS SELECT count(*) AS paid_posts, count(*) FILTER (WHERE jsonb_array_length(tags) > 0) AS name_an_account,
  count(*) FILTER (WHERE jsonb_array_length(tags) = 0 AND page_read) AS checked_names_nobody,
  count(*) FILTER (WHERE jsonb_array_length(tags) = 0 AND NOT page_read) AS not_checked_yet FROM posts;"
echo "== 2. What became of the accounts they name =="
run "WITH $POSTS SELECT substr(what, 3) AS result, count(*) AS accounts FROM fate GROUP BY what ORDER BY what;"
echo "== 3. Refused for no blue tick: newest 30 =="
run "WITH $POSTS SELECT string_agg('@' || h || coalesce(' (' || left(name, 30) || ')', ''), '  ' ORDER BY newest DESC, h) AS refused
  FROM (SELECT * FROM fate WHERE what LIKE '3%' ORDER BY newest DESC, h LIMIT 30) z;" | sed 's/^ *//' | fold -s -w 140
echo "== 4. Planner passes: the last 12 =="
if [[ -r "$LOG" ]]; then
  { grep -a 'outreach summary' "$LOG" || true; } | tail -n 12 | sed -E 's/^(.{18}).*(queued=[0-9]+).*/  \1  \2/'
  echo "  worker restarts: $(pm2 jlist 2>/dev/null | grep -o '"name":"ds-sales-worker".\{0,4000\}' | grep -o '"restart_time":[0-9]*' | head -n 1 || true)"
else echo "  cannot read $LOG"; fi
echo "-- end"

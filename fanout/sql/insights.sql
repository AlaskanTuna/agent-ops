-- Claude Code context use for `fanout insights`: this period against the one before.
-- Read by fanout/src/commands/insights.ts, which replaces:
--   __TRANSCRIPTS__  absolute glob of the Claude Code transcripts
--   __FROM_TS__      start of the earlier period (ISO)
--   __MID_TS__       start of the current period (ISO)
-- One API response is written once per content block, so lines are grouped by message id.
-- Each thread reserves buffers for the longest allowed line, so these three keep memory under 1 GB.
SET threads = 2;
SET preserve_insertion_order = false;
WITH raw AS (
  SELECT
    sessionId AS sid,
    coalesce(isSidechain, false) AS side,
    try_cast("timestamp" AS TIMESTAMPTZ) AS ts,
    message ->> 'id' AS id,
    message ->> 'model' AS model,
    message -> 'usage' AS u
  FROM read_json(
    '__TRANSCRIPTS__',
    format = 'newline_delimited',
    ignore_errors = true,
    maximum_object_size = 33554432,
    columns = {type: 'VARCHAR', "timestamp": 'VARCHAR', sessionId: 'VARCHAR', isSidechain: 'BOOLEAN', message: 'JSON'}
  )
  WHERE type = 'assistant'
),
turns AS (
  SELECT
    id,
    -- A resumed session repeats earlier responses. Always count them under the same session.
    min(sid) AS sid,
    bool_or(side) AS side,
    min(ts) AS ts,
    max(coalesce((u ->> 'input_tokens')::BIGINT, 0)) AS fresh,
    max(coalesce((u ->> 'cache_read_input_tokens')::BIGINT, 0)) AS cached,
    max(coalesce((u ->> 'cache_creation_input_tokens')::BIGINT, 0)) AS written,
    max(coalesce((u ->> 'output_tokens')::BIGINT, 0)) AS output
  FROM raw
  WHERE id IS NOT NULL AND u IS NOT NULL AND model <> '<synthetic>'
  GROUP BY id
),
sized AS (
  SELECT
    *,
    fresh + cached + written AS ctx,
    CASE WHEN ts >= '__MID_TS__'::TIMESTAMPTZ THEN 'now' ELSE 'before' END AS period,
    row_number() OVER (PARTITION BY sid, side ORDER BY ts) AS n,
    count(*) OVER (PARTITION BY sid) AS session_turns
  FROM turns
  WHERE ts >= '__FROM_TS__'::TIMESTAMPTZ
)
SELECT
  period,
  count(DISTINCT sid) FILTER (session_turns > 1) AS sessions,
  count(*) AS turns,
  sum(ctx)::DOUBLE AS ctx_tokens,
  sum(output)::DOUBLE AS output_tokens,
  (100.0 * sum(cached) / nullif(sum(ctx), 0))::DOUBLE AS cache_hit_pct,
  (100.0 * sum(ctx) FILTER (ctx > 400000) / nullif(sum(ctx), 0))::DOUBLE AS over_400k_pct,
  avg(ctx) FILTER (NOT side AND session_turns > 1)::DOUBLE AS avg_turn_ctx,
  median(ctx) FILTER (n = 1 AND NOT side AND session_turns > 1)::DOUBLE AS start_ctx
FROM sized
GROUP BY period;

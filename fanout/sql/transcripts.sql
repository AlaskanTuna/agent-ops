WITH messages AS (
  SELECT
    filename AS path,
    sessionId AS sid,
    coalesce(isSidechain, false) AS side,
    try_cast("timestamp" AS TIMESTAMPTZ) AS ts,
    message ->> 'id' AS id,
    message ->> 'model' AS model,
    message -> 'usage' AS u
  FROM read_json(
    __TRANSCRIPTS__, filename = true,
    format = 'newline_delimited',
    ignore_errors = true,
    maximum_object_size = 33554432,
    columns = {type: 'VARCHAR', "timestamp": 'VARCHAR', sessionId: 'VARCHAR', isSidechain: 'BOOLEAN', message: 'JSON'}
  )
  WHERE type = 'assistant'
)
SELECT path, sid, side, ts, id,
    coalesce((u ->> 'input_tokens')::BIGINT, 0) AS fresh,
    coalesce((u ->> 'cache_read_input_tokens')::BIGINT, 0) AS cached,
    coalesce((u ->> 'cache_creation_input_tokens')::BIGINT, 0) AS written,
    coalesce((u ->> 'output_tokens')::BIGINT, 0) AS output
  FROM messages
  WHERE id IS NOT NULL AND u IS NOT NULL AND model <> '<synthetic>'

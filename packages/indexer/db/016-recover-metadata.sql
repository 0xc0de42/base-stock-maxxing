-- One recovery pass for leases exhausted before the metadata plan fix.
-- Fresh installs have no published views yet. Never revive invalid metadata,
-- cancelled work, older generations, or events outside the verified prefix.
DO $$
BEGIN
  IF to_regclass('chain_v1.stream_head') IS NULL THEN
    RETURN;
  END IF;

  UPDATE fusion_app.job j
  SET state = 'pending', attempts = 0, failure_code = NULL, next_retry_at = NULL
  FROM fusion_app.consumer_cursor c
    JOIN chain_v1.stream_head h USING (scope_id, generation_id, stream_id)
  WHERE j.kind = 'metadata' AND j.handler_version = 1
    AND j.state = 'failed' AND j.failure_code = 'ATTEMPTS_EXHAUSTED'
    AND j.stream_id = 'local' AND j.consumer = 'fusion'
    AND (j.scope_id, j.generation_id, j.stream_id, j.consumer, j.epoch) =
        (c.scope_id, c.generation_id, c.stream_id, c.consumer, c.epoch)
    AND j.block_number <= c.through_block
    AND j.block_number BETWEEN h.from_block AND h.through_block
    AND (j.block_number < h.through_block OR j.block_hash = h.through_hash)
    AND EXISTS (
      SELECT 1 FROM chain_v1.checkpoint b
      WHERE (b.scope_id, b.generation_id, b.stream_id, b.through_block, b.through_hash) =
            (j.scope_id, j.generation_id, j.stream_id, j.block_number, j.block_hash)
    )
    AND EXISTS (
      SELECT 1 FROM chain_v1.event_log e
      WHERE e.kind = 'PortfolioCreated'
        AND (e.scope_id, e.generation_id, e.stream_id, e.block_number, e.block_hash, e.event_id) =
            (j.scope_id, j.generation_id, j.stream_id, j.block_number, j.block_hash, j.event_id)
    );
END $$;

-- Do not wait for the next consumer reconciliation to hide orphaned effects.
-- A valid completed effect can survive an epoch change at a later block.
CREATE OR REPLACE VIEW fusion_app.canonical_token_enrichment AS
SELECT e.scope_id, e.generation_id, e.stream_id, e.token, e.source_event_id,
       e.enrichment_version, e.name, e.symbol, e.provenance, e.observed_at,
       p.vault, l.block_number, l.block_hash
FROM fusion_app.token_enrichment e
JOIN chain_v1.portfolio p USING (scope_id, generation_id, stream_id, token)
JOIN chain_v1.event_log l USING (scope_id, generation_id, stream_id)
JOIN chain_v1.checkpoint c USING (scope_id, generation_id, stream_id)
JOIN chain_v1.stream_head h USING (scope_id, generation_id, stream_id)
WHERE p.creation_event_id = e.source_event_id AND p.source_id = l.source_id AND p.token = p.vault
  AND l.event_id = e.source_event_id AND l.emitter = p.factory AND l.kind = 'PortfolioCreated'
  AND l.block_number = c.through_block AND l.block_hash = c.through_hash
  AND c.through_block BETWEEN h.from_block AND h.through_block
  AND (c.through_block <> h.through_block OR c.through_hash = h.through_hash)
  AND EXISTS (
    SELECT 1 FROM fusion_app.job j
    WHERE j.scope_id = e.scope_id AND j.generation_id = e.generation_id AND j.stream_id = e.stream_id
      AND j.event_id = e.source_event_id AND j.block_number = l.block_number AND j.block_hash = l.block_hash
      AND j.kind = 'metadata' AND j.handler_version = e.enrichment_version AND j.state = 'completed'
  );

GRANT SELECT ON fusion_app.canonical_token_enrichment TO fusion;

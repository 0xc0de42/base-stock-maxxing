CREATE OR REPLACE VIEW chain_ops.canonical_price WITH (security_barrier = true) AS
SELECT o.*
FROM chain_ops.basket_price o
JOIN chain_ops.active_head h USING (scope_id,generation_id,runtime_generation,manifest_hash)
JOIN chain_v1.checkpoint c ON c.scope_id=o.scope_id AND c.generation_id=o.generation_id
  AND c.stream_id='local' AND c.through_block=o.block_number
  AND c.through_hash=o.block_hash AND c.through_timestamp=o.block_timestamp
JOIN chain_v1.portfolio p ON p.scope_id=c.scope_id AND p.generation_id=c.generation_id
  AND p.stream_id=c.stream_id AND p.vault=o.vault AND p.factory=o.factory AND p.launch_block<=o.block_number
JOIN chain_v1.factory_binding b ON b.scope_id=p.scope_id AND b.generation_id=p.generation_id
  AND b.stream_id=p.stream_id AND b.source_id=p.source_id AND b.executor=o.executor
JOIN chain_v1.vault_asset a ON a.scope_id=p.scope_id AND a.generation_id=p.generation_id
  AND a.stream_id=p.stream_id AND a.vault=o.vault AND a.asset=o.asset AND a.child_vault IS NULL
WHERE o.measured_at<=now() AND o.block_number<=h.block_number
  AND (o.block_number<h.block_number OR o.block_hash=h.block_hash)
  AND (o.factory<>h.factory OR b.route_policy_version IS DISTINCT FROM 1 OR o.method='aerodrome'
    OR EXISTS (SELECT 1 FROM fusion_app.route_registration r
      WHERE r.scope_id=o.scope_id AND r.generation_id=o.generation_id
        AND r.factory=o.factory AND r.executor=o.executor AND r.asset=o.asset
        AND r.route_digest=o.route_digest AND r.block_number<=o.block_number));

CREATE OR REPLACE VIEW chain_ops.pending_valuation WITH (security_barrier = true) AS
SELECT s.*
FROM chain_ops.basket_sample s
JOIN chain_ops.active_head h USING (scope_id,generation_id,runtime_generation,manifest_hash)
JOIN chain_v1.checkpoint c ON c.scope_id=s.scope_id AND c.generation_id=s.generation_id
  AND c.stream_id='local' AND c.through_block=s.block_number
  AND c.through_hash=s.block_hash AND c.through_timestamp=s.block_timestamp
LEFT JOIN fusion_app.valuation_progress p ON p.scope_id=s.scope_id AND p.generation_id=s.generation_id
  AND p.runtime_generation=s.runtime_generation AND p.manifest_hash=s.manifest_hash AND p.block_hash=s.block_hash
WHERE s.block_number<=h.block_number AND (s.block_number<h.block_number OR s.block_hash=h.block_hash)
  AND (p.evidence IS NULL OR p.evidence<s.evidence);

GRANT SELECT ON chain_ops.canonical_price, chain_ops.pending_valuation TO fusion;

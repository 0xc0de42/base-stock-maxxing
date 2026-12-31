-- Publish only the covered prefix. Checkpoint callbacks validate each interval
-- against receipts before committing the checkpoint and head in one transaction.
CREATE OR REPLACE VIEW chain_v1.route_coverage WITH (security_barrier=true) AS
WITH intervals AS (
  SELECT c.*, lag(through_block) OVER ordered AS prior_block, lag(through_hash) OVER ordered AS prior_hash
  FROM chain_v1.base_checkpoint c
  WINDOW ordered AS (PARTITION BY scope_id,generation_id,stream_id ORDER BY through_block)
)
SELECT w.scope_id,w.generation_id,w.stream_id,w.pin_number::bigint,w.pin_hash,
       h.from_block::bigint,h.through_block::bigint,h.through_block=w.pin_number AS complete
FROM chain_v1.base_launch_window w
JOIN chain_v1.base_stream_head h USING(scope_id,generation_id,stream_id)
JOIN chain_v1.base_checkpoint first USING(scope_id,generation_id,stream_id)
JOIN chain_v1.base_checkpoint last USING(scope_id,generation_id,stream_id)
WHERE h.from_block=w.start_block AND h.through_block BETWEEN h.from_block AND w.pin_number
  AND w.hours BETWEEN 1 AND 168 AND w.cutoff=w.pin_timestamp-w.hours*3600
  AND first.from_block=w.start_block AND first.through_block=w.start_block AND first.through_hash=w.start_hash
  AND first.through_timestamp > w.cutoff
  AND last.through_block=h.through_block AND last.through_hash=h.through_hash
  AND (h.through_block<w.pin_number OR (h.through_hash=w.pin_hash AND last.through_timestamp=w.pin_timestamp))
  AND EXISTS (SELECT 1 FROM chain_v1.factory_binding b WHERE b.scope_id=w.scope_id AND b.generation_id=w.generation_id
    AND b.stream_id='local' AND b.pin_block=w.pin_number AND b.pin_hash=w.pin_hash AND b.route_policy_version IN (1,2))
  AND NOT EXISTS (SELECT 1 FROM intervals c WHERE c.through_block<=h.through_block
    AND (c.from_block<>coalesce(c.prior_block+1,h.from_block) OR c.through_block<c.from_block
         OR c.previous_hash IS DISTINCT FROM c.prior_hash))
  AND NOT EXISTS (SELECT 1 FROM unnest(w.factories) AS factory WHERE NOT EXISTS (
    SELECT 1 FROM chain_v1.base_source s WHERE s.source_id=factory AND s.emitter=factory AND s.family='clanker'
      AND s.rpc_chain=8453 AND s.origin_chain=8453 AND s.end_block=w.pin_number
      AND s.start_block=greatest(w.start_block,s.deployment_block)));

CREATE OR REPLACE VIEW chain_v1.route_launch WITH (security_barrier=true) AS
SELECT l.scope_id,l.generation_id,l.stream_id,l.event_id,l.token,l.factory AS issuer,l.version,
       l.position_id::numeric,l.paired,l.pool_id,l.position,
       e.block_number::bigint,e.block_hash,e.transaction_hash,e.transaction_index,e.log_index
FROM chain_v1.base_clanker_launch l
JOIN chain_v1.base_event_log e USING(scope_id,generation_id,stream_id,event_id)
JOIN chain_v1.base_source s USING(scope_id,generation_id,stream_id,source_id)
JOIN chain_v1.base_launch_window w USING(scope_id,generation_id,stream_id)
JOIN chain_v1.route_coverage h USING(scope_id,generation_id,stream_id)
WHERE e.kind=CASE WHEN l.version='v5' THEN 'Launched' ELSE 'TokenCreated' END
  AND e.emitter=l.factory AND e.source_id=l.factory AND s.abi_revision=l.version AND l.factory=ANY(w.factories)
  AND e.block_timestamp>w.cutoff AND e.block_timestamp<=w.pin_timestamp
  AND e.block_number BETWEEN s.start_block AND h.through_block
  AND (e.block_number<>w.pin_number OR e.block_hash=w.pin_hash);

-- A single verified transaction proves only its launch. It never advances
-- the covered prefix and cannot overlap the contiguous launch window.
CREATE OR REPLACE VIEW chain_v1.historical_launch WITH (security_barrier=true) AS
SELECT l.*
FROM chain_ops.historical_launch l
JOIN chain_v1.base_launch_window w USING(scope_id,generation_id,stream_id,pin_number,pin_hash)
JOIN chain_v1.route_coverage h USING(scope_id,generation_id,stream_id,pin_number,pin_hash)
JOIN chain_v1.base_source s USING(scope_id,generation_id,stream_id)
WHERE l.block_number BETWEEN s.deployment_block AND w.start_block-1 AND l.block_timestamp<=w.cutoff
  AND l.issuer=ANY(w.factories) AND l.issuer=s.emitter AND l.issuer=s.source_id AND l.version=s.abi_revision
  AND s.family='clanker' AND s.rpc_chain=8453 AND s.origin_chain=8453 AND s.end_block=l.pin_number;

CREATE OR REPLACE VIEW chain_v1.launch_metadata WITH (security_barrier=true) AS
SELECT l.scope_id,l.generation_id,l.stream_id,l.event_id,l.token,l.name,l.symbol,l.pair_type,e.block_timestamp::bigint
FROM chain_v1.base_clanker_launch l
JOIN chain_v1.base_event_log e USING(scope_id,generation_id,stream_id,event_id)
JOIN chain_v1.route_launch r USING(scope_id,generation_id,stream_id,event_id,token)
UNION ALL
SELECT scope_id,generation_id,stream_id,event_id,token,name,symbol,pair_type,block_timestamp
FROM chain_v1.historical_launch;

GRANT SELECT ON chain_v1.launch_metadata TO fusion;

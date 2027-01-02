-- Both streams must belong to the published fork. The reader alone verifies
-- this head. A Ponder checkpoint at a different hash cannot authorize it.
CREATE OR REPLACE VIEW fusion_app.route_execution AS
SELECT h.*, s.stream_id, b.route_policy_version AS policy_version,
       jsonb_build_object('scopeId',h.scope_id,'generationId',h.generation_id,
         'profile',h.profile,'chainId',h.chain_id,'runtimeGeneration',h.runtime_generation,
         'pinNumber',h.pin_number,'pinHash',h.pin_hash,'instanceId',h.instance_id,
         'factory',h.factory,'executor',h.executor,'deploymentHash',h.deployment_hash,
         'headHash',h.block_hash) || CASE WHEN b.route_policy_version=2 THEN '{"policy":2}'::jsonb ELSE '{}'::jsonb END AS fork
FROM chain_ops.active_head h
JOIN chain_v1.stream_head s USING (scope_id,generation_id)
JOIN chain_v1.checkpoint c USING (scope_id,generation_id,stream_id)
JOIN chain_v1.source f USING (scope_id,generation_id,stream_id)
JOIN chain_v1.factory_binding b USING (scope_id,generation_id,stream_id,source_id)
JOIN chain_v1.checkpoint proof USING (scope_id,generation_id,stream_id)
WHERE h.profile IN ('dev','stage','demo') AND h.chain_id=31337 AND s.stream_id='local'
  AND h.block_number BETWEEN s.from_block AND s.through_block
  AND (h.block_number<s.through_block OR h.block_hash=s.through_hash)
  AND c.through_block=h.block_number AND c.through_hash=h.block_hash AND c.through_timestamp=h.block_timestamp
  AND f.family='clanker-vault' AND f.version=5 AND f.emitter=h.factory AND f.source_id=h.factory
  AND f.anchor_hash=h.deployment_hash AND f.deployment_block BETWEEN h.pin_number+1 AND h.block_number
  AND b.version=5 AND b.route_policy_version IN (1,2) AND b.executor=h.executor
  AND b.fork_instance=h.instance_id AND b.pin_block=h.pin_number AND b.pin_hash=h.pin_hash
  AND b.settlement_token='0x833589fcd6edb6e08f4c7c32d4f71b54bda02913'
  AND proof.through_block=b.binding_block AND proof.through_hash=b.binding_hash
  AND b.binding_block BETWEEN f.deployment_block AND h.block_number
  AND EXISTS (SELECT 1 FROM chain_v1.source x WHERE x.scope_id=h.scope_id AND x.generation_id=h.generation_id
    AND x.stream_id=s.stream_id AND x.family='local-executor' AND x.version=1
    AND x.source_id=h.executor AND x.emitter=h.executor AND x.abi_revision='local-executor-v1'
    AND x.deployment_block BETWEEN h.pin_number+1 AND f.deployment_block);

-- Registration evidence is also usable outside the launch window for
-- existing holdings. Never let this view create a launch.
CREATE OR REPLACE VIEW fusion_app.route_registration AS
SELECT r.*, e.block_number, e.block_hash, e.transaction_hash, e.transaction_index, e.log_index
FROM chain_v1.route_registration r
JOIN chain_v1.event_log e USING (scope_id,generation_id,stream_id,event_id)
JOIN chain_v1.checkpoint c USING (scope_id,generation_id,stream_id)
JOIN chain_v1.checkpoint proof USING (scope_id,generation_id,stream_id)
JOIN fusion_app.route_execution h USING (scope_id,generation_id,stream_id,factory,executor)
WHERE r.route_policy_version=h.policy_version AND e.kind='RouteRegistered'
  AND r.verifier='0x2546bcd3c84621e976d8185a91a922ae77ecec30'
  AND e.emitter=r.executor AND e.source_id=r.executor
  AND c.through_block=e.block_number AND c.through_hash=e.block_hash AND c.through_timestamp=e.block_timestamp
  AND proof.through_block=r.binding_block AND proof.through_hash=r.binding_hash
  AND r.binding_block BETWEEN e.block_number AND h.block_number
  AND ((r.evidence='state' AND r.attestation_position_id IS NULL)
    OR (r.evidence='calldata-and-state' AND r.attestation_position_id=
       CASE WHEN r.issuer IN ('0x250c9fb2b411b48273f69879007803790a6aea47','0x9b84fce5dcd9a38d2d01d5d72373f6b6b067c3e1')
          THEN r.position_id ELSE 0 END));

CREATE OR REPLACE VIEW fusion_app.covered_launch AS
WITH candidates AS (
  SELECT l.* FROM chain_v1.route_launch l
  JOIN chain_v1.route_coverage c USING (scope_id,generation_id,stream_id)
  WHERE l.block_number BETWEEN c.from_block AND c.through_block
  UNION ALL
  SELECT scope_id,generation_id,stream_id,event_id,token,issuer,version,position_id,paired,pool_id,
         NULL::jsonb AS position,block_number,block_hash,transaction_hash,transaction_index,log_index
  FROM chain_v1.historical_launch
)
SELECT * FROM (
  SELECT l.*, row_number() OVER (PARTITION BY l.scope_id,l.generation_id,l.stream_id,l.token
    ORDER BY l.block_number,l.transaction_index,l.log_index) AS priority,
    count(*) OVER (PARTITION BY l.scope_id,l.generation_id,l.stream_id,l.block_number,l.transaction_index,l.log_index)
      AS occurrences
  FROM candidates l
  JOIN chain_v1.route_coverage c USING (scope_id,generation_id,stream_id)
  JOIN fusion_app.route_execution h USING (scope_id,generation_id,pin_number,pin_hash)
  WHERE l.stream_id='base'
    AND c.through_block<=c.pin_number AND (l.block_number<c.pin_number OR l.block_hash=c.pin_hash)
) AS ranked WHERE priority=1 AND occurrences=1;

CREATE OR REPLACE VIEW fusion_app.route_target AS
-- Verify registration checkpoints once per statement, even when a fork has many launches.
WITH registrations AS MATERIALIZED (SELECT * FROM fusion_app.route_registration)
SELECT h.scope_id,h.generation_id,h.stream_id,l.stream_id AS launch_stream_id,l.event_id,
       l.token,l.issuer,l.version,h.factory,h.executor,h.policy_version,h.runtime_generation,
       h.manifest_hash,h.deployment_hash,h.instance_id,h.pin_hash,h.fork,
       h.block_number,h.block_hash,h.expires_at AS head_expires_at,
       jsonb_build_object('eventId',l.event_id,'blockNumber',l.block_number,'blockHash',l.block_hash,
         'transactionHash',l.transaction_hash,'transactionIndex',l.transaction_index,'logIndex',l.log_index) AS launch,
       jsonb_build_object('token',l.token,'issuer',l.issuer,'version',l.version,
         'positionId',l.position_id::text,'paired',l.paired,'poolId',l.pool_id,'position',l.position) AS facts,
       r.event_id AS registration_id, r.route_digest AS registration_digest,
       CASE WHEN r.event_id IS NOT NULL THEN jsonb_build_object('eventId',r.event_id,
         'digest',r.route_digest,'route',r.route,'positionId',r.position_id::text) END AS registration,
       v.evidence AS readiness,v.expires_at AS verifier_expires_at,
       ARRAY[base.epoch,local.epoch] AS epochs
FROM fusion_app.route_execution h
JOIN fusion_app.covered_launch l USING (scope_id,generation_id)
LEFT JOIN fusion_app.consumer_cursor base ON base.scope_id=h.scope_id AND base.generation_id=h.generation_id
  AND base.stream_id=l.stream_id AND base.consumer='fusion'
LEFT JOIN fusion_app.consumer_cursor local ON local.scope_id=h.scope_id AND local.generation_id=h.generation_id
  AND local.stream_id=h.stream_id AND local.consumer='fusion'
LEFT JOIN fusion_app.verifier_readiness v ON v.scope_id=h.scope_id AND v.generation_id=h.generation_id
  AND v.evidence->'binding'->'fork'=h.fork AND v.observed_at<=now() AND v.expires_at>now() AND h.profile<>'demo'
LEFT JOIN chain_v1.route_registration raw ON raw.scope_id=h.scope_id AND raw.generation_id=h.generation_id
  AND raw.stream_id=h.stream_id AND raw.executor=h.executor AND raw.asset=l.token
LEFT JOIN registrations r ON r.scope_id=raw.scope_id AND r.generation_id=raw.generation_id
  AND r.stream_id=raw.stream_id AND r.event_id=raw.event_id AND r.issuer=l.issuer
  AND (l.position_id IS NULL OR r.position_id=l.position_id)
WHERE (raw.event_id IS NULL OR r.event_id IS NOT NULL)
  AND NOT (l.version='v5' AND l.paired='0x0000000000000000000000000000000000000000' AND l.pool_id IS NULL)
  AND CASE WHEN l.version IN ('v4','v5') THEN l.paired IS NOT NULL ELSE l.position_id IS NOT NULL END;

CREATE OR REPLACE VIEW fusion_app.route_job AS
SELECT t.*,j.id,j.revision,j.state,j.attempts,j.lease_token,j.lease_expires_at,j.failure_code,
       j.discovery_hash,j.discovery_number,j.source_registration_id,
       (d.through_hash IS NOT NULL AND
         (j.source_registration_id IS NULL OR j.source_registration_id IS NOT DISTINCT FROM t.registration_id)
         AND (j.state<>'rejected' OR j.source_registration_id IS NOT DISTINCT FROM t.registration_id)) AS valid_anchor,
       (i.result IS NOT NULL AND i.result->>'kind'<>'unknown' AND a.through_hash IS NOT NULL) AS has_input,
       i.result AS input,i.block_number AS input_number,i.block_hash AS input_hash,i.attempt AS input_attempt,
       (t.registration->'route'->>'kind' IS NOT DISTINCT FROM 'v4') AS reusable,
       (j.source_registration_id IS NOT DISTINCT FROM t.registration_id AND j.epochs=t.epochs) AS same_source
FROM fusion_app.route_target t
JOIN fusion_app.resolve_route j USING (scope_id,generation_id,stream_id,launch_stream_id,event_id,
  token,issuer,version,launch,factory,executor,policy_version,runtime_generation,manifest_hash,deployment_hash,
  instance_id,pin_hash,facts)
LEFT JOIN chain_v1.checkpoint d ON d.scope_id=j.scope_id AND d.generation_id=j.generation_id AND d.stream_id=j.stream_id
  AND d.through_block=j.discovery_number AND d.through_hash=j.discovery_hash AND d.through_block<=t.block_number
LEFT JOIN chain_ops.route_input i ON i.job_id=j.id AND i.revision=j.revision
  AND i.registration_id IS NOT DISTINCT FROM t.registration_id
LEFT JOIN chain_v1.checkpoint a ON a.scope_id=j.scope_id AND a.generation_id=j.generation_id AND a.stream_id=j.stream_id
  AND a.through_block=i.block_number AND a.through_hash=i.block_hash AND a.through_block<=t.block_number;

-- Keep structural work separate from checks. A matching indexed V4
-- registration already includes every pool key. V3 still needs pool addresses.
CREATE OR REPLACE VIEW chain_ops.pending_route_input WITH (security_barrier=true) AS
SELECT j.scope_id,j.generation_id,j.id,j.revision,j.registration_id,j.block_number,j.block_hash,
       j.facts || jsonb_build_object('id',j.id::text,'revision',j.revision,'fork',j.fork,
         'registration',j.registration,'blockNumber',j.block_number) AS task
FROM fusion_app.route_job j
WHERE j.state='waiting' AND NOT j.reusable AND NOT j.has_input;

CREATE OR REPLACE VIEW fusion_app.saved_route AS
SELECT j.*,p.route,p.route_digest,p.pool_refs,p.attestation_position_id,p.source_kind,
       j.facts || jsonb_build_object('id',j.id::text,'revision',j.revision,'fork',j.fork,
         'registration',j.registration,'blockNumber',j.block_number,'readiness',j.readiness,
         'route',p.route,'digest',p.route_digest,'poolRefs',p.pool_refs,
         'attestationPositionId',p.attestation_position_id::text) AS task
FROM fusion_app.route_job j
JOIN fusion_app.token_route p ON p.job_id=j.id AND p.revision=j.revision AND p.issuer=j.issuer
  AND p.discovery_number=j.discovery_number AND p.discovery_hash=j.discovery_hash
WHERE j.state='completed' AND j.valid_anchor
  AND (j.registration_id IS NULL OR j.registration_digest=p.route_digest)
  AND (p.source_kind='registration')=(j.source_registration_id IS NOT NULL)
  AND (p.route->>'kind'='v4' OR EXISTS (
    SELECT 1 FROM chain_ops.route_input i WHERE i.job_id=p.job_id AND i.revision=p.revision
      AND i.block_hash=p.discovery_hash AND i.block_number=p.discovery_number
      AND i.registration_id IS NOT DISTINCT FROM j.source_registration_id
      AND i.result->>'kind' IN ('v3','registered')
      AND ARRAY(SELECT pool->>'address' FROM jsonb_array_elements(i.result->'pools') pool)=p.pool_refs));

CREATE OR REPLACE VIEW chain_ops.saved_route WITH (security_barrier=true) AS
SELECT p.scope_id,p.generation_id,p.id,p.revision,p.registration_id,p.block_number,p.block_hash,
       p.task,p.route_digest,p.token,q.request_id,q.requested_at
FROM fusion_app.saved_route p
LEFT JOIN fusion_app.route_review q ON q.job_id=p.id AND q.revision=p.revision AND q.route_digest=p.route_digest
  AND q.block_hash=p.block_hash AND q.requested_at<=now() AND q.deadline>now();

CREATE OR REPLACE VIEW fusion_app.checked_route AS
SELECT p.*,c.request_id,c.attempt,c.status,c.reason,c.checked_at,c.expires_at,c.buy,c.sale,c.liquidity,
       (c.expires_at>now() AND c.checked_at<=now() AND c.buy>0 AND c.sale>0 AND c.liquidity>0 AND
         ((c.status='registered' AND p.registration_id IS NOT NULL)
          OR (c.status='simulated' AND p.registration_id IS NULL AND p.readiness IS NOT NULL))) AS passing,c.spot_usdc,c.token_decimals
FROM fusion_app.saved_route p
LEFT JOIN chain_ops.route_check c
  ON c.job_id=p.id AND c.revision=p.revision AND c.route_digest=p.route_digest
  AND c.block_hash=p.block_hash AND c.block_number=p.block_number
  AND c.registration_id IS NOT DISTINCT FROM p.registration_id;

CREATE OR REPLACE VIEW fusion_app.tradable_clanker AS
SELECT p.scope_id,p.generation_id,p.stream_id,p.launch_stream_id,p.token,p.issuer,p.version,p.factory,
       p.executor,p.policy_version,p.event_id,p.launch,p.route,p.route_digest,p.pool_refs,
       p.block_number,p.block_hash,p.registration_id,p.registration_id IS NULL AS registration_required,
       p.checked_at,least(p.expires_at,p.head_expires_at,
         CASE WHEN p.registration_id IS NULL THEN p.verifier_expires_at END) AS expires_at,
       e.name,e.symbol,p.spot_usdc,p.token_decimals
FROM fusion_app.checked_route p
LEFT JOIN fusion_app.token_enrichment e ON e.scope_id=p.scope_id AND e.generation_id=p.generation_id
  AND e.stream_id=p.launch_stream_id AND e.source_event_id=p.event_id AND e.token=p.token AND e.enrichment_version=1
WHERE p.passing;

CREATE OR REPLACE VIEW fusion_app.ready_clanker AS
SELECT * FROM fusion_app.tradable_clanker WHERE registration_id IS NOT NULL AND NOT registration_required;
GRANT SELECT ON fusion_app.ready_clanker TO fusion;

GRANT SELECT ON fusion_app.route_execution, fusion_app.route_registration, fusion_app.covered_launch,
  fusion_app.route_target, fusion_app.route_job, fusion_app.saved_route, fusion_app.checked_route,
  fusion_app.tradable_clanker, chain_v1.route_coverage TO fusion;
GRANT SELECT ON chain_ops.pending_route_input, chain_ops.saved_route TO chain_reader;

-- Interactive reviews need the exact execution head, including completed
-- scheduling. Never use an older covered hash after the fork advances.
CREATE OR REPLACE VIEW fusion_app.review_checkpoint AS
SELECT h.scope_id,h.generation_id,h.runtime_generation,h.manifest_hash,h.deployment_hash,
       h.block_number,h.block_hash,h.block_timestamp,h.policy_version,h.factory
FROM fusion_app.route_execution h
JOIN chain_v1.stream_head s USING (scope_id,generation_id,stream_id)
JOIN fusion_app.consumer_cursor c USING (scope_id,generation_id,stream_id)
WHERE s.through_block=h.block_number AND s.through_hash=h.block_hash
  AND c.consumer='fusion' AND c.through_block=h.block_number AND c.through_hash=h.block_hash
  AND c.partial_block IS NULL AND c.reconciled_at BETWEEN now()-interval '120 seconds' AND now()
  AND h.verified_at>clock_timestamp()-interval '30 seconds' AND h.expires_at>clock_timestamp();

CREATE OR REPLACE VIEW chain_ops.pending_review WITH (security_barrier=true) AS
SELECT q.*,h.block_timestamp,h.factory
FROM fusion_app.review_request q JOIN fusion_app.review_checkpoint h
  USING (scope_id,generation_id,runtime_generation,manifest_hash,deployment_hash,block_number,block_hash,policy_version)
WHERE q.requested_at<=now() AND q.deadline>clock_timestamp();

-- The outer join distinguishes a pending answer from a lost binding.
CREATE OR REPLACE VIEW fusion_app.current_review WITH (security_barrier=true) AS
SELECT q.scope_id,q.generation_id,q.request_id,q.action_digest,q.block_hash,q.sender,r.result,r.expires_at
FROM chain_ops.pending_review q LEFT JOIN chain_ops.review_result r
  ON q.scope_id=r.scope_id AND q.generation_id=r.generation_id AND q.request_id=r.request_id
  AND q.action_digest=r.action_digest AND q.manifest_hash=r.manifest_hash
  AND q.runtime_generation=r.runtime_generation AND q.deployment_hash=r.deployment_hash
  AND q.block_number=r.block_number AND q.block_hash=r.block_hash AND q.policy_version=r.policy_version
  AND q.sender IS NOT DISTINCT FROM r.sender AND r.verified_at BETWEEN q.requested_at AND now()
  AND r.expires_at>clock_timestamp() AND r.expires_at<=q.deadline;
GRANT SELECT ON chain_ops.pending_review TO chain_reader;
GRANT SELECT ON fusion_app.review_checkpoint, fusion_app.current_review TO fusion;

-- Child evidence is a projection of the same short-lived result. Retaining
-- another copy would extend the lifetime of a draft beyond its request.
CREATE OR REPLACE VIEW chain_ops.child_probe WITH (security_barrier=true) AS
SELECT q.scope_id,q.generation_id,q.request_id,q.manifest_hash,q.deployment_hash,
       q.block_hash,q.policy_version,q.payload->>'draftDigest' AS draft_digest,
       a.item->>'child' AS child,a.item->'count' AS selection_count,a.item->>'admission' AS admission,r.expires_at
FROM chain_ops.pending_review q JOIN fusion_app.current_review r USING (scope_id,generation_id,request_id,action_digest,block_hash)
CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.result->'answers')='array'
  THEN r.result->'answers' ELSE '[]'::jsonb END) WITH ORDINALITY AS a(item,position)
WHERE q.sender IS NULL AND q.payload->>'draftDigest'=r.result->>'draftDigest'
  AND a.item->>'admission' IN ('eligible','unknown','unavailable')
  AND a.item->>'child'=q.payload->'candidates'->(a.position::int-1)->>'child'
  AND a.item->'count'=q.payload->'candidates'->(a.position::int-1)->'count';
GRANT SELECT ON chain_ops.child_probe TO chain_reader;

-- No page request can add a token to the signing queue.
-- Ranking changes scheduling only. It never substitutes for an indexed launch or evidence.
CREATE OR REPLACE VIEW chain_ops.clanker_rank AS
SELECT scope_id,generation_id,item->>'address' AS token,rank
FROM chain_ops.clanker_trending, jsonb_array_elements(tokens) WITH ORDINALITY AS feed(item,rank)
WHERE fetched_at BETWEEN statement_timestamp()-interval '5 minutes' AND statement_timestamp();
GRANT SELECT ON chain_ops.clanker_rank TO chain_reader,fusion;

CREATE OR REPLACE VIEW fusion_app.registration_candidate AS
SELECT c.scope_id,c.generation_id,c.instance_id,c.deployment_hash,c.executor,c.policy_version,
 c.token,c.route_digest,c.block_hash,CASE WHEN r.token IS NOT NULL THEN 'operator' ELSE 'ranking' END AS origin,
 t.rank
FROM fusion_app.checked_route c
LEFT JOIN fusion_app.registration_request r USING(scope_id,generation_id,instance_id,deployment_hash,executor,policy_version,token,route_digest)
LEFT JOIN chain_ops.clanker_rank t USING(scope_id,generation_id,token)
WHERE c.passing AND c.registration_id IS NULL AND c.policy_version=2 AND c.fork->>'profile' IN ('dev','stage') AND c.fork->>'chainId'='31337'
 AND (r.token IS NOT NULL OR t.token IS NOT NULL)
 AND least(c.head_expires_at,c.expires_at,c.verifier_expires_at)>clock_timestamp();

CREATE OR REPLACE VIEW fusion_app.trending_disposition AS
SELECT t.scope_id,t.generation_id,rank,item->>'address' AS token,item->>'symbol' AS symbol,
 t.fetched_at,CASE
 WHEN c.passing AND c.registration_id IS NOT NULL THEN 'ready'
 WHEN q.state IN ('submitted','confirming') THEN q.state
 WHEN c.passing THEN 'awaiting_registration'
 WHEN j.state='rejected' OR c.status='failed' THEN 'rejected'
 WHEN c.expires_at<=now() THEN 'stale'
 WHEN j.id IS NOT NULL OR p.outcome='VERIFIED' THEN 'checking'
 ELSE 'missing_proof' END AS disposition,
 coalesce(j.failure_code,c.reason,CASE WHEN j.id IS NULL THEN p.outcome END) AS reason
FROM chain_ops.clanker_trending t CROSS JOIN LATERAL jsonb_array_elements(t.tokens) WITH ORDINALITY AS feed(item,rank)
LEFT JOIN chain_ops.active_head h ON h.scope_id=t.scope_id AND h.generation_id=t.generation_id
LEFT JOIN chain_ops.trending_proof p ON p.scope_id=t.scope_id AND p.generation_id=t.generation_id
 AND p.pin_hash=h.pin_hash AND p.token=item->>'address'
LEFT JOIN fusion_app.route_job j ON j.scope_id=t.scope_id AND j.generation_id=t.generation_id AND j.token=item->>'address'
LEFT JOIN fusion_app.checked_route c ON c.id=j.id AND c.revision=j.revision
LEFT JOIN fusion_app.registration_queue q ON q.scope_id=c.scope_id AND q.generation_id=c.generation_id
 AND q.instance_id=c.instance_id AND q.deployment_hash=c.deployment_hash AND q.executor=c.executor
 AND q.policy_version=c.policy_version AND q.token=c.token AND q.route_digest=c.route_digest;
GRANT SELECT ON fusion_app.registration_candidate,fusion_app.trending_disposition TO fusion;

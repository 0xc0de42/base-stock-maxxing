-- The Base publication replaces these empty, read-only contracts with the
-- active contiguous range and canonical event/receipt join. No service role
-- can populate them, even when the local executor already knows a token.
CREATE VIEW chain_v1.route_coverage AS
  SELECT NULL::text AS scope_id, NULL::text AS generation_id, 'base'::text AS stream_id,
    NULL::bigint AS pin_number, NULL::text AS pin_hash, NULL::bigint AS from_block,
    NULL::bigint AS through_block, NULL::boolean AS complete WHERE false;
CREATE VIEW chain_v1.route_launch AS
  SELECT NULL::text AS scope_id, NULL::text AS generation_id, 'base'::text AS stream_id,
    NULL::text AS event_id, NULL::text AS token, NULL::text AS issuer, NULL::text AS version,
    NULL::numeric AS position_id, NULL::text AS paired, NULL::text AS pool_id, NULL::jsonb AS position,
    NULL::bigint AS block_number, NULL::text AS block_hash, NULL::text AS transaction_hash,
    NULL::integer AS transaction_index, NULL::integer AS log_index WHERE false;

-- This job has two streams and a deployment in its natural key. The surrogate
-- key identifies that immutable tuple to the reader. A new revision fences
-- all leases and published observations from a replaced discovery anchor.
CREATE TABLE fusion_app.resolve_route (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  stream_id text NOT NULL CHECK (stream_id = 'local'),
  launch_stream_id text NOT NULL CHECK (launch_stream_id = 'base'),
  event_id fusion_app.hash NOT NULL,
  token text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  issuer text NOT NULL CHECK (issuer ~ '^0x[0-9a-f]{40}$'),
  version text NOT NULL,
  launch jsonb NOT NULL,
  facts jsonb NOT NULL,
  epochs bigint[] NOT NULL,
  factory text NOT NULL CHECK (factory ~ '^0x[0-9a-f]{40}$'),
  executor text NOT NULL CHECK (executor ~ '^0x[0-9a-f]{40}$'),
  policy_version int NOT NULL CHECK (policy_version = 1),
  runtime_generation text NOT NULL,
  manifest_hash fusion_app.hash NOT NULL,
  deployment_hash fusion_app.hash NOT NULL,
  instance_id fusion_app.hash NOT NULL,
  pin_hash fusion_app.hash NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','running','completed','rejected')),
  attempts int NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token uuid,
  lease_expires_at timestamptz,
  source_registration_id fusion_app.hash,
  discovery_number bigint,
  discovery_hash fusion_app.hash,
  failure_code text CHECK (failure_code IN ('NOT_ON_FORK','UNSUPPORTED_POOL','UNSUPPORTED_CURRENCY','UNSUPPORTED_HOOK')),
  CHECK ((state='running') = (lease_token IS NOT NULL)),
  CHECK ((state='running') = (lease_expires_at IS NOT NULL)),
  CHECK ((state='rejected') = (failure_code IS NOT NULL)),
  CHECK ((state IN ('completed','rejected')) = (discovery_number IS NOT NULL)),
  CHECK ((discovery_number IS NULL) = (discovery_hash IS NULL)),
  UNIQUE (scope_id,generation_id,stream_id,launch_stream_id,event_id,token,factory,executor,policy_version,
          runtime_generation,manifest_hash,deployment_hash,instance_id,pin_hash)
);
CREATE INDEX route_by_asset ON fusion_app.resolve_route(scope_id,generation_id,executor,policy_version,token);

CREATE TABLE fusion_app.token_route (
  job_id bigint PRIMARY KEY REFERENCES fusion_app.resolve_route(id),
  revision uuid NOT NULL,
  issuer text NOT NULL CHECK (issuer ~ '^0x[0-9a-f]{40}$'),
  route jsonb NOT NULL CHECK (route->>'kind' IN ('v3','v4')),
  route_digest fusion_app.hash NOT NULL,
  attestation_position_id numeric NOT NULL CHECK (scale(attestation_position_id)=0 AND
    attestation_position_id>=0 AND attestation_position_id<power(2::numeric,256)),
  pool_refs text[] NOT NULL CHECK (cardinality(pool_refs) BETWEEN 1 AND 2),
  source_kind text NOT NULL CHECK (source_kind IN ('discovery','registration')),
  discovery_number bigint NOT NULL CHECK (discovery_number>0),
  discovery_hash fusion_app.hash NOT NULL
);

CREATE TABLE fusion_app.verifier_readiness (
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  observed_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL,
  evidence jsonb NOT NULL,
  CHECK (expires_at > observed_at AND expires_at <= observed_at + interval '30 seconds'),
  PRIMARY KEY (scope_id,generation_id)
);

CREATE SEQUENCE chain_ops.route_attempt;
CREATE TABLE chain_ops.route_input (
  job_id bigint PRIMARY KEY,
  revision uuid NOT NULL,
  registration_id text CHECK (registration_id ~ '^0x[0-9a-f]{64}$'),
  block_number bigint NOT NULL CHECK (block_number>0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  attempt bigint NOT NULL CHECK (attempt>0),
  lease_expires_at timestamptz,
  retry_at timestamptz,
  result jsonb,
  CHECK ((result IS NULL) = (lease_expires_at IS NOT NULL)),
  CHECK (result->>'kind' IN ('v3','v4','v5','registered','rejected','unknown')),
  CHECK ((retry_at IS NOT NULL) = (result->>'kind'='unknown'))
);

CREATE TABLE chain_ops.route_check (
  job_id bigint NOT NULL,
  revision uuid NOT NULL,
  route_digest text NOT NULL CHECK (route_digest ~ '^0x[0-9a-f]{64}$'),
  registration_id text CHECK (registration_id ~ '^0x[0-9a-f]{64}$'),
  block_number bigint NOT NULL CHECK (block_number>0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  attempt bigint NOT NULL CHECK (attempt>0),
  started_at timestamptz NOT NULL,
  lease_expires_at timestamptz,
  checked_at timestamptz,
  expires_at timestamptz,
  retry_at timestamptz,
  status text CHECK (status IN ('registered','simulated','failed','unknown')),
  reason text,
  buy numeric, sale numeric, liquidity numeric,
  PRIMARY KEY (job_id,route_digest,block_hash),
  CHECK ((status IS NULL) = (lease_expires_at IS NOT NULL)),
  CHECK ((status IS NULL) = (checked_at IS NULL)),
  CHECK (checked_at >= started_at),
  CHECK ((status IN ('registered','simulated')) = (expires_at IS NOT NULL)),
  CHECK (expires_at > checked_at AND expires_at <= started_at + interval '120 seconds'),
  CHECK (status <> 'registered' OR registration_id IS NOT NULL),
  CHECK (status <> 'simulated' OR registration_id IS NULL),
  CHECK ((status IN ('unknown','failed')) = (reason IS NOT NULL)),
  CHECK ((status='unknown') = (retry_at IS NOT NULL)),
  CHECK (CASE WHEN status IN ('registered','simulated') THEN
            num_nonnulls(buy,sale,liquidity)=3 AND buy>0 AND sale>0 AND liquidity>0
            AND scale(buy)=0 AND scale(sale)=0 AND scale(liquidity)=0
            AND greatest(buy,sale,liquidity)<power(2::numeric,256)
         ELSE num_nonnulls(buy,sale,liquidity)=0 END)
);
CREATE INDEX route_check_expiry ON chain_ops.route_check(block_hash,expires_at);
GRANT SELECT, INSERT, UPDATE ON fusion_app.resolve_route, fusion_app.token_route, fusion_app.verifier_readiness TO fusion;
GRANT DELETE ON fusion_app.verifier_readiness TO fusion;
GRANT USAGE ON SEQUENCE fusion_app.resolve_route_id_seq TO fusion;
GRANT USAGE ON SEQUENCE chain_ops.route_attempt TO chain_reader;
GRANT SELECT, INSERT, UPDATE ON chain_ops.route_input, chain_ops.route_check TO chain_reader;

-- An expiring request for independent read-only quotes. There is no sender,
-- transaction or registration intent. A timeout cannot trigger a write.
CREATE TABLE fusion_app.route_review (
  job_id bigint PRIMARY KEY REFERENCES fusion_app.resolve_route(id),
  revision uuid NOT NULL,
  route_digest fusion_app.hash NOT NULL,
  block_hash fusion_app.hash NOT NULL,
  request_id uuid NOT NULL DEFAULT gen_random_uuid(),
  requested_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  deadline timestamptz NOT NULL DEFAULT statement_timestamp()+interval '8 seconds',
  CHECK (deadline > requested_at AND deadline <= requested_at+interval '8 seconds')
);
ALTER TABLE chain_ops.route_check ADD COLUMN request_id uuid;
GRANT SELECT,INSERT,UPDATE,DELETE ON fusion_app.route_review TO fusion;

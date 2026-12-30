CREATE DOMAIN fusion_app.identifier AS text CHECK (btrim(VALUE) <> '');
CREATE DOMAIN fusion_app.hash AS text CHECK (VALUE ~ '^0x[0-9a-f]{64}$');
CREATE DOMAIN fusion_app.height AS numeric(78) CHECK (VALUE >= 0 AND VALUE <> 'NaN');

-- Only fully processed boundaries go into through_block / through_hash. A
-- partial position must record the exact range being drained, even at startup.
CREATE TABLE fusion_app.consumer_cursor (
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  stream_id fusion_app.identifier NOT NULL,
  consumer fusion_app.identifier NOT NULL,
  through_block fusion_app.height,
  through_hash fusion_app.hash,
  partial_block fusion_app.height,
  partial_hash fusion_app.hash,
  transaction_index integer CHECK (transaction_index >= 0),
  log_index integer CHECK (log_index >= 0),
  consumed_count integer CHECK (consumed_count > 0),
  target_block fusion_app.height,
  target_hash fusion_app.hash,
  version bigint NOT NULL DEFAULT 0 CHECK (version >= 0),
  epoch bigint NOT NULL DEFAULT 0 CHECK (epoch >= 0),
  reconciled_at timestamptz,
  PRIMARY KEY (scope_id, generation_id, stream_id, consumer),
  CHECK ((through_block IS NULL) = (through_hash IS NULL)),
  CHECK (num_nonnulls(partial_block, partial_hash, transaction_index, log_index,
                      consumed_count, target_block, target_hash) IN (0, 7)),
  CHECK (partial_block > through_block AND partial_block <= target_block),
  CHECK (partial_block <> target_block OR partial_hash = target_hash)
);

CREATE TABLE fusion_app.consumer_anchor (
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  stream_id fusion_app.identifier NOT NULL,
  consumer fusion_app.identifier NOT NULL,
  through_block fusion_app.height NOT NULL,
  through_hash fusion_app.hash NOT NULL,
  PRIMARY KEY (scope_id, generation_id, stream_id, consumer, through_block),
  FOREIGN KEY (scope_id, generation_id, stream_id, consumer)
    REFERENCES fusion_app.consumer_cursor
);

CREATE TABLE fusion_app.job (
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  stream_id fusion_app.identifier NOT NULL,
  consumer fusion_app.identifier NOT NULL,
  kind text NOT NULL CHECK (kind = 'metadata'),
  event_id fusion_app.hash NOT NULL,
  handler_version integer NOT NULL CHECK (handler_version > 0),
  block_number fusion_app.height NOT NULL,
  block_hash fusion_app.hash NOT NULL,
  epoch bigint NOT NULL CHECK (epoch >= 0),
  state text NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'running', 'completed', 'cancelled', 'failed')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  lease_token fusion_app.identifier,
  lease_expires_at timestamptz,
  next_retry_at timestamptz,
  failure_code fusion_app.identifier,
  PRIMARY KEY (scope_id, generation_id, stream_id, consumer, kind, event_id, handler_version),
  FOREIGN KEY (scope_id, generation_id, stream_id, consumer)
    REFERENCES fusion_app.consumer_cursor,
  CHECK ((state = 'running') = (lease_token IS NOT NULL)),
  CHECK ((state = 'running') = (lease_expires_at IS NOT NULL)),
  CHECK (state NOT IN ('running', 'completed') OR attempts > 0),
  CHECK (next_retry_at IS NULL OR state = 'pending'),
  CHECK (state <> 'failed' OR failure_code IS NOT NULL)
);

CREATE INDEX job_recovery ON fusion_app.job
  (scope_id, generation_id, stream_id, consumer, state, next_retry_at, lease_expires_at)
  WHERE state IN ('pending', 'running');

-- Keep provenance independent of the physical generation's lifetime.
CREATE TABLE fusion_app.token_enrichment (
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  stream_id fusion_app.identifier NOT NULL,
  token text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  source_event_id fusion_app.hash NOT NULL,
  enrichment_version integer NOT NULL CHECK (enrichment_version > 0),
  name fusion_app.identifier NOT NULL,
  symbol fusion_app.identifier NOT NULL,
  provenance fusion_app.identifier NOT NULL,
  observed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope_id, generation_id, stream_id, token, source_event_id, enrichment_version)
);

-- Reader verification and Ponder coverage are independent watermarks.
CREATE TABLE chain_ops.verified_head (
  scope_id text PRIMARY KEY CHECK (btrim(scope_id) <> ''),
  runtime_generation text NOT NULL CHECK (btrim(runtime_generation) <> ''),
  block_number numeric(78) NOT NULL CHECK (block_number >= 0 AND block_number <> 'NaN'),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  verified_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at > verified_at)
);

GRANT USAGE ON SCHEMA chain_v1, chain_ops TO fusion, chain_reader;
GRANT USAGE ON SCHEMA fusion_app TO fusion;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  fusion_app.consumer_cursor, fusion_app.consumer_anchor, fusion_app.job,
  fusion_app.token_enrichment TO fusion;
GRANT SELECT, INSERT, UPDATE ON chain_ops.verified_head TO chain_reader;

-- Immutable receipt evidence, separate from both the ranking cache and the
-- contiguous Ponder ledger. No provider labels or claimed pool identities.
CREATE TABLE chain_ops.historical_launch (
  scope_id text NOT NULL,
  generation_id text NOT NULL,
  stream_id text NOT NULL DEFAULT 'base' CHECK (stream_id='base'),
  pin_number bigint NOT NULL,
  pin_hash fusion_app.hash NOT NULL,
  event_id fusion_app.hash NOT NULL,
  block_number bigint NOT NULL CHECK (block_number>0 AND block_number<pin_number),
  block_hash fusion_app.hash NOT NULL,
  block_timestamp bigint NOT NULL CHECK (block_timestamp>0),
  transaction_hash fusion_app.hash NOT NULL,
  transaction_index integer NOT NULL CHECK (transaction_index>=0),
  log_index integer NOT NULL CHECK (log_index>=0),
  token text NOT NULL CHECK (token ~ '^0x[0-9a-f]{40}$'),
  issuer text NOT NULL CHECK (issuer ~ '^0x[0-9a-f]{40}$'),
  version text NOT NULL,
  paired text CHECK (paired ~ '^0x[0-9a-f]{40}$'),
  pool_id fusion_app.hash,
  position_id numeric,
  name text,
  symbol text,
  pair_type text,
  PRIMARY KEY(scope_id,generation_id,pin_hash,token),
  UNIQUE(scope_id,generation_id,pin_hash,block_number,log_index)
);
GRANT SELECT, INSERT ON chain_ops.historical_launch TO chain_reader;

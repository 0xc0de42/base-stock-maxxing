-- Earlier leases lack an independently verified deployment identity. They
-- cannot authorize a read in the new protocol. Reissue from a fresh check.
DELETE FROM chain_ops.verified_head;
ALTER TABLE chain_ops.verified_head
  DROP CONSTRAINT verified_head_pkey,
  ADD COLUMN generation_id text NOT NULL CHECK (btrim(generation_id) <> ''),
  ADD COLUMN chain_id integer NOT NULL CHECK (chain_id = 31337),
  ADD COLUMN profile text NOT NULL CHECK (profile IN ('fixture','demo','dev','stage')),
  ADD COLUMN instance_id text NOT NULL CHECK (instance_id ~ '^0x[0-9a-f]{64}$'),
  ADD COLUMN pin_number bigint CHECK (pin_number > 0),
  ADD COLUMN pin_hash text CHECK (pin_hash ~ '^0x[0-9a-f]{64}$'),
  ADD COLUMN deployment_hash text NOT NULL CHECK (deployment_hash ~ '^0x[0-9a-f]{64}$'),
  ADD COLUMN manifest_hash text NOT NULL CHECK (manifest_hash ~ '^0x[0-9a-f]{64}$'),
  ADD COLUMN factory text NOT NULL CHECK (factory ~ '^0x[0-9a-f]{40}$'),
  ADD COLUMN executor text NOT NULL CHECK (executor ~ '^0x[0-9a-f]{40}$'),
  ADD COLUMN block_timestamp bigint NOT NULL CHECK (block_timestamp > 0),
  ADD COLUMN invalidated boolean NOT NULL DEFAULT false,
  ADD PRIMARY KEY (scope_id, generation_id),
  ADD CHECK (runtime_generation ~ '^[0-9a-f]{64}$'),
  ADD CHECK ((profile = 'fixture') = (pin_number IS NULL) AND (pin_number IS NULL) = (pin_hash IS NULL)),
  ADD CHECK (pin_number < block_number);

-- Preserve raw samples even while the index is behind. There is deliberately
-- no FK to a Ponder generation and no invented row for an unsampled block.
CREATE TABLE chain_ops.asset_observation (
  scope_id text NOT NULL CHECK (btrim(scope_id) <> ''),
  generation_id text NOT NULL CHECK (btrim(generation_id) <> ''),
  runtime_generation text NOT NULL CHECK (runtime_generation ~ '^[0-9a-f]{64}$'),
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^0x[0-9a-f]{64}$'),
  block_number bigint NOT NULL CHECK (block_number > 0),
  block_timestamp bigint NOT NULL CHECK (block_timestamp > 0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  asset text NOT NULL CHECK (asset ~ '^0x[0-9a-f]{40}$'),
  source text NOT NULL CHECK (source ~ '^0x[0-9a-f]{40}$'),
  method text NOT NULL CHECK (method IN
    ('totalSupply','assetKind','collateralBalance','balanceOf','cashBalance','closed','totalOwed')),
  argument text CHECK (argument ~ '^0x[0-9a-f]{40}$'),
  measured_at timestamptz NOT NULL,
  raw_value numeric CHECK (scale(raw_value) = 0 AND raw_value >= 0 AND raw_value < power(2::numeric,256)),
  failure text CHECK (failure IN ('REVERTED','EMPTY_RESULT','INVALID_RESULT','BATCH_LIMIT')),
  CHECK (num_nonnulls(raw_value, failure) = 1),
  CHECK ((method IN ('balanceOf','collateralBalance','assetKind')) = (argument IS NOT NULL)),
  CHECK (method <> 'assetKind' OR (asset = argument AND raw_value <= 3)),
  CHECK (method <> 'closed' OR raw_value <= 1),
  UNIQUE NULLS NOT DISTINCT (scope_id,generation_id,runtime_generation,manifest_hash,
    block_hash,asset,source,method,argument)
);
CREATE INDEX observation_height ON chain_ops.asset_observation
  (scope_id,generation_id,block_number,block_hash);
GRANT SELECT, INSERT, UPDATE ON chain_ops.asset_observation TO chain_reader;

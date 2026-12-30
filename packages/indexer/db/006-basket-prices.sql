-- A stored path can be vault-specific (V2), or shared by one executor
-- (V5). Never turn a holding price into a public discovery candidate.
CREATE TABLE chain_ops.basket_price (
  scope_id text NOT NULL,
  generation_id text NOT NULL,
  runtime_generation text NOT NULL CHECK (runtime_generation ~ '^[0-9a-f]{64}$'),
  manifest_hash text NOT NULL CHECK (manifest_hash ~ '^0x[0-9a-f]{64}$'),
  block_number bigint NOT NULL CHECK (block_number > 0),
  block_hash text NOT NULL CHECK (block_hash ~ '^0x[0-9a-f]{64}$'),
  block_timestamp bigint NOT NULL CHECK (block_timestamp > 0),
  vault text NOT NULL CHECK (vault ~ '^0x[0-9a-f]{40}$'),
  factory text NOT NULL CHECK (factory ~ '^0x[0-9a-f]{40}$'),
  executor text NOT NULL CHECK (executor ~ '^0x[0-9a-f]{40}$'),
  asset text NOT NULL CHECK (asset ~ '^0x[0-9a-f]{40}$'),
  method text NOT NULL CHECK (method IN ('aerodrome','v3','v4')),
  route_digest text CHECK (route_digest ~ '^0x[0-9a-f]{64}$'),
  -- Raw settlement units per raw asset unit. A multi-hop product
  -- can exceed uint256. Only positive, liquid samples are recorded.
  numerator numeric NOT NULL CHECK (scale(numerator)=0 AND numerator > 0 AND numerator < power(2::numeric,960)),
  denominator numeric NOT NULL CHECK (scale(denominator)=0 AND denominator > 0 AND denominator < power(2::numeric,960)),
  measured_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (scope_id,generation_id,runtime_generation,manifest_hash,block_hash,vault,asset)
);
GRANT SELECT, INSERT, UPDATE (measured_at) ON chain_ops.basket_price TO chain_reader;

-- A receipt records the amount of usable evidence for one observed hash.
-- The reader can make several passes, including before Ponder catches up.
CREATE TABLE chain_ops.basket_sample (
  scope_id text NOT NULL,
  generation_id text NOT NULL,
  runtime_generation text NOT NULL,
  manifest_hash text NOT NULL,
  block_number bigint NOT NULL,
  block_hash text NOT NULL,
  block_timestamp bigint NOT NULL,
  evidence bigint NOT NULL CHECK (evidence>0),
  PRIMARY KEY (scope_id,generation_id,runtime_generation,manifest_hash,block_hash)
);
GRANT SELECT, INSERT, UPDATE ON chain_ops.basket_sample TO chain_reader;

CREATE TABLE fusion_app.valuation_progress (
  scope_id text NOT NULL,
  generation_id text NOT NULL,
  runtime_generation text NOT NULL,
  manifest_hash text NOT NULL,
  block_hash text NOT NULL,
  evidence bigint NOT NULL CHECK (evidence>0),
  PRIMARY KEY (scope_id,generation_id,runtime_generation,manifest_hash,block_hash)
);
GRANT SELECT, INSERT, UPDATE ON fusion_app.valuation_progress TO fusion;

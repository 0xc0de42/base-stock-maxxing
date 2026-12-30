-- Anchors from an older build carry no accounting proof. A fresh generation
-- must drain from the first source before it can serve totals.
ALTER TABLE fusion_app.consumer_anchor
  ADD COLUMN accounting_version integer CHECK (accounting_version > 0),
  ADD COLUMN through_timestamp fusion_app.height,
  ADD COLUMN trade_count integer CHECK (trade_count >= 0),
  ADD COLUMN deposit_total bigint CHECK (deposit_total >= 0),
  ADD COLUMN native_total bigint CHECK (native_total >= 0),
  ADD CHECK (num_nonnulls(accounting_version, through_timestamp, trade_count, deposit_total, native_total) IN (0,5));

-- Count the expected contributions in the time range independently of the
-- contribution rows themselves. Empty blocks never enter the time index.
CREATE INDEX anchor_trade_window ON fusion_app.consumer_anchor
  (scope_id, generation_id, stream_id, consumer, accounting_version, through_timestamp, through_block)
  INCLUDE (trade_count) WHERE trade_count > 0;

CREATE TABLE fusion_app.trade_contribution (
  scope_id fusion_app.identifier NOT NULL,
  generation_id fusion_app.identifier NOT NULL,
  stream_id fusion_app.identifier NOT NULL,
  accounting_version integer NOT NULL CHECK (accounting_version > 0),
  event_id fusion_app.hash NOT NULL,
  block_number fusion_app.height NOT NULL,
  block_hash fusion_app.hash NOT NULL,
  block_timestamp fusion_app.height NOT NULL,
  factory text NOT NULL CHECK (factory ~ '^0x[0-9a-f]{40}$'),
  vault text NOT NULL CHECK (vault ~ '^0x[0-9a-f]{40}$'),
  category text NOT NULL CHECK (category IN ('direct', 'nested', 'internal')),
  quote fusion_app.height NOT NULL CHECK (quote < power(2::numeric,256)),
  PRIMARY KEY (scope_id, generation_id, stream_id, accounting_version, event_id)
);
CREATE INDEX trade_window ON fusion_app.trade_contribution
  (scope_id, generation_id, stream_id, accounting_version, block_timestamp, vault);
CREATE INDEX trade_rewind ON fusion_app.trade_contribution
  (scope_id, generation_id, stream_id, block_number);
GRANT SELECT, INSERT, DELETE ON fusion_app.trade_contribution TO fusion;

-- Observations survive a compatible generation rebuild. Join their exact
-- height, hash, time and vault identity to the selected generation on read.
CREATE TABLE fusion_app.valuation_mark (
  scope_id fusion_app.identifier NOT NULL,
  vault text NOT NULL CHECK (vault ~ '^0x[0-9a-f]{40}$'),
  factory text NOT NULL CHECK (factory ~ '^0x[0-9a-f]{40}$'),
  block_number fusion_app.height NOT NULL,
  block_hash fusion_app.hash NOT NULL,
  block_timestamp fusion_app.height NOT NULL,
  method text NOT NULL CHECK (method = 'stored-route-spot-backing'),
  basket jsonb NOT NULL CHECK (jsonb_typeof(basket) = 'object'),
  complete boolean NOT NULL,
  numerator numeric CHECK (numerator >= 0 AND numerator < 'Infinity' AND scale(numerator)=0),
  denominator numeric CHECK (denominator > 0 AND denominator < 'Infinity' AND scale(denominator)=0),
  PRIMARY KEY (scope_id, vault, block_hash, method),
  CHECK ((numerator IS NOT NULL) = complete AND (denominator IS NOT NULL) = complete),
  CHECK (basket->'block'->>'number' IS NOT DISTINCT FROM block_number::text AND
         basket->'block'->>'hash' IS NOT DISTINCT FROM block_hash)
);
CREATE INDEX valuation_history ON fusion_app.valuation_mark (scope_id, vault, block_number);
GRANT SELECT, INSERT, UPDATE ON fusion_app.valuation_mark TO fusion;

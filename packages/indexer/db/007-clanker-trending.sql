-- Off-chain discovery only. Never join this cache to execution evidence.
CREATE TABLE chain_ops.clanker_trending (
  scope_id text NOT NULL,
  generation_id text NOT NULL,
  tokens jsonb NOT NULL CHECK (jsonb_typeof(tokens) = 'array' AND jsonb_array_length(tokens) BETWEEN 1 AND 100),
  fetched_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY (scope_id, generation_id)
);
GRANT SELECT, INSERT, UPDATE ON chain_ops.clanker_trending TO chain_reader;
GRANT SELECT ON chain_ops.clanker_trending TO fusion;

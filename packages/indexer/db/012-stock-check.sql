-- Latest observation per deployment and asset. A head change immediately
-- invalidates it even if its wall-clock lease has time remaining.
CREATE TABLE chain_ops.stock_check (
 scope_id text NOT NULL, generation_id text NOT NULL, runtime_generation text NOT NULL,
 manifest_hash text NOT NULL, executor text NOT NULL, asset text NOT NULL, pool text NOT NULL,
 block_number bigint NOT NULL, block_hash text NOT NULL,
 checked_at timestamptz NOT NULL DEFAULT statement_timestamp(),
 outcome text NOT NULL CHECK (outcome IN ('ready','unusable','buy_failed','sale_failed','rpc_failure')),
 cost numeric, proceeds numeric, spot numeric,
 CHECK (outcome <> 'ready' OR (cost IS NOT NULL AND proceeds IS NOT NULL AND spot IS NOT NULL
    AND cost > 0 AND proceeds > 0 AND spot > 0)),
 PRIMARY KEY(scope_id,generation_id,runtime_generation,manifest_hash,executor,asset)
);
GRANT SELECT,INSERT,UPDATE ON chain_ops.stock_check TO chain_reader;
GRANT SELECT ON chain_ops.stock_check TO fusion;

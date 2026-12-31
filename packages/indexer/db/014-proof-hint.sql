-- A fork may return null for transactions after its pin. Keep a feed
-- timestamp hint distinct from receipt-proven block numbers.
ALTER TABLE chain_ops.trending_proof DROP CONSTRAINT trending_proof_outcome_check,
 ADD CHECK (outcome IN ('MISSING_HINT','POST_PIN','POST_PIN_HINT','INVALID_HISTORICAL_LAUNCH',
 'UNSUPPORTED_FACTORY','UPSTREAM_FAILURE','VERIFIED'));

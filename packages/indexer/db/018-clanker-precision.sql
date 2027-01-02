-- Older checks are usable until they expire. Never infer precision from a price.
ALTER TABLE chain_ops.route_check ADD COLUMN token_decimals smallint
  CHECK (token_decimals BETWEEN 0 AND 18);

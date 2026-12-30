-- Older observations have no spot measurement. Prices are display data only.
ALTER TABLE chain_ops.route_check ADD COLUMN spot_usdc numeric
  CHECK (spot_usdc > 0 AND spot_usdc < 1e72 AND scale(spot_usdc) <= 48);

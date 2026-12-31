-- Allow a later successful ERC-20 metadata read to fill missing V5 labels.
-- The reader cannot update receipt evidence or the launch identity.
GRANT UPDATE (name, symbol) ON chain_ops.historical_launch TO chain_reader;

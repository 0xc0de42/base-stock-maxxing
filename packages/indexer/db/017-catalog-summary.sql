-- One replaceable display projection per vault. History remains in valuation_mark.
-- A null projection is a dirty slot. Writers and refreshes contend on the same
-- key even on first publication, so a concurrent backfill cannot be lost.
CREATE TABLE fusion_app.catalog_summary (
  scope_id fusion_app.identifier NOT NULL,
  vault text NOT NULL CHECK (vault ~ '^0x[0-9a-f]{40}$'),
  generation_id fusion_app.identifier,
  factory text CHECK (factory ~ '^0x[0-9a-f]{40}$'),
  launch_block fusion_app.height,
  initial_shares fusion_app.height,
  isolated boolean,
  block_number fusion_app.height,
  block_hash fusion_app.hash,
  block_timestamp fusion_app.height,
  performance jsonb CHECK (jsonb_typeof(performance) = 'object'),
  PRIMARY KEY (scope_id, vault),
  CHECK (performance IS NULL OR
    (generation_id IS NOT NULL AND factory IS NOT NULL AND launch_block IS NOT NULL
     AND initial_shares IS NOT NULL AND isolated IS NOT NULL AND block_number >= launch_block AND block_number IS NOT NULL AND block_hash IS NOT NULL
     AND block_timestamp IS NOT NULL))
);
GRANT SELECT, INSERT, UPDATE ON fusion_app.catalog_summary TO fusion;

-- A late historical import, even one below the head, can change a return.
-- Parent links are irrelevant to performance. Replaying the same sample is free.
CREATE FUNCTION fusion_app.invalidate_catalog_summary() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' AND
     (OLD.scope_id,OLD.vault,OLD.factory,OLD.block_number,OLD.block_hash,OLD.block_timestamp,
      OLD.numerator,OLD.denominator,OLD.basket->'supply') IS NOT DISTINCT FROM
     (NEW.scope_id,NEW.vault,NEW.factory,NEW.block_number,NEW.block_hash,NEW.block_timestamp,
      NEW.numerator,NEW.denominator,NEW.basket->'supply') THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' OR (TG_OP = 'UPDATE' AND (OLD.scope_id,OLD.vault) <> (NEW.scope_id,NEW.vault)) THEN
    INSERT INTO fusion_app.catalog_summary(scope_id,vault) VALUES(OLD.scope_id,OLD.vault)
    ON CONFLICT(scope_id,vault) DO UPDATE SET performance=NULL;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    INSERT INTO fusion_app.catalog_summary(scope_id,vault) VALUES(NEW.scope_id,NEW.vault)
    ON CONFLICT(scope_id,vault) DO UPDATE SET performance=NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER catalog_summary_changed AFTER INSERT OR UPDATE OR DELETE ON fusion_app.valuation_mark
  FOR EACH ROW EXECUTE FUNCTION fusion_app.invalidate_catalog_summary();

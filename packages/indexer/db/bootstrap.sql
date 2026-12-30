-- Run in a single transaction, as an administrator in a fresh PostgreSQL 16 database. Set per-login
-- passwords separately. No service role owns the database or another's schema.
CREATE ROLE ponder LOGIN;
CREATE ROLE migrator LOGIN;
CREATE ROLE chain_reader LOGIN;
CREATE ROLE fusion LOGIN;

REVOKE CREATE ON SCHEMA public FROM PUBLIC;

DO $$
BEGIN
  EXECUTE format('REVOKE ALL ON DATABASE %I FROM PUBLIC', current_database());
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO ponder, migrator, chain_reader, fusion', current_database());
  -- Ponder creates each physical namespace, its sync schema and temporary tables.
  EXECUTE format('GRANT CREATE, TEMP ON DATABASE %I TO ponder', current_database());
END $$;

CREATE SCHEMA chain_v1 AUTHORIZATION migrator;
CREATE SCHEMA chain_ops AUTHORIZATION migrator;
CREATE SCHEMA fusion_app AUTHORIZATION migrator;

SET LOCAL ROLE migrator;
CREATE TABLE fusion_app.schema_migration (
  version integer PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
RESET ROLE;

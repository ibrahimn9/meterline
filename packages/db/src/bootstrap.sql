-- Cluster-level setup run by the migration runner before any migration, as the login in
-- DATABASE_MIGRATE_URL. Roles are from LLD 1 §2; idempotent so it can run on every deploy.
DO $$ BEGIN
  CREATE ROLE meterline_owner NOLOGIN;            -- owns tables, runs migrations
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE meterline_app   LOGIN NOBYPASSRLS;  -- api, ingest, sink, worker (tenant-scoped work)
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE meterline_system LOGIN NOBYPASSRLS; -- cron schedulers that scan across tenants
EXCEPTION WHEN duplicate_object THEN NULL; END $$;

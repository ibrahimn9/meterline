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
DO $$ BEGIN
  CREATE ROLE meterline_resolver NOLOGIN NOBYPASSRLS; -- owns pre-tenant lookup functions (ADR-015)
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
DO $$ BEGIN
  CREATE ROLE meterline_jobs NOLOGIN NOBYPASSRLS;     -- owns cross-tenant job functions (ADR-015 pattern)
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
-- The owner creates those functions and hands them to the resolver and jobs roles.
GRANT meterline_resolver TO meterline_owner;
GRANT meterline_jobs TO meterline_owner;

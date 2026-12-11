-- LLD 1 §3.3 Catalog (immutable versions)

CREATE TYPE aggregation AS ENUM ('count', 'sum', 'max', 'unique_count');
CREATE TABLE metrics (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  code       text NOT NULL CHECK (code ~ '^[a-z0-9_]{1,64}$'),
  name       text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);
CREATE TABLE metric_versions (
  id           uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id    uuid NOT NULL,
  metric_id    uuid NOT NULL REFERENCES metrics(id),
  version      integer NOT NULL,
  aggregation  aggregation NOT NULL,
  property     text CHECK (property ~ '^[A-Za-z0-9_]{1,64}$'),
  filters      jsonb NOT NULL DEFAULT '[]',        -- [{"property":"model","op":"in","values":["large"]}]
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (metric_id, version),
  CHECK ((aggregation = 'count') = (property IS NULL))
);

CREATE TYPE pricing_model AS ENUM ('flat', 'per_unit', 'graduated', 'volume', 'package');
CREATE TABLE plans (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL REFERENCES tenants(id),
  code       text NOT NULL,
  name       text NOT NULL,
  currency   char(3) NOT NULL DEFAULT 'EUR' CHECK (currency = 'EUR'),  -- BR-04
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, code)
);
CREATE TABLE plan_versions (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL,
  plan_id       uuid NOT NULL REFERENCES plans(id),
  version       integer NOT NULL,
  base_fee      numeric(30,12) NOT NULL DEFAULT 0 CHECK (base_fee >= 0),
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (plan_id, version)
);
CREATE TABLE charges (
  id                uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id         uuid NOT NULL,
  plan_version_id   uuid NOT NULL REFERENCES plan_versions(id),
  metric_version_id uuid NOT NULL REFERENCES metric_versions(id),
  model             pricing_model NOT NULL,
  config            jsonb NOT NULL,                -- validated by the pricing schema (LLD 4 §2)
  free_units        numeric(38,12) NOT NULL DEFAULT 0 CHECK (free_units >= 0),
  position          smallint NOT NULL,
  UNIQUE (plan_version_id, position)
);

SELECT enable_tenant_rls(t) FROM unnest(ARRAY[
  'metrics', 'metric_versions', 'plans', 'plan_versions', 'charges']::regclass[]) AS t;

GRANT SELECT, INSERT, UPDATE ON metrics, plans TO meterline_app;
-- metric_versions, plan_versions, charges: GRANT SELECT, INSERT only (no UPDATE/DELETE) → BR-20, FR-PLN-06
GRANT SELECT, INSERT ON metric_versions, plan_versions, charges TO meterline_app;

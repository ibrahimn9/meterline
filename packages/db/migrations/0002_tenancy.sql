-- LLD 1 §3.1 Tenancy

CREATE TABLE tenants (
  id              uuid PRIMARY KEY DEFAULT uuidv7(),
  name            text NOT NULL,
  invoice_prefix  text NOT NULL UNIQUE CHECK (invoice_prefix ~ '^[A-Z0-9]{2,8}$'),
  grace_hours     smallint NOT NULL DEFAULT 24 CHECK (grace_hours BETWEEN 0 AND 72),   -- BR-50
  ingest_rate_per_s integer NOT NULL DEFAULT 2000,                                    -- Q7
  ingest_burst    integer NOT NULL DEFAULT 10000,
  created_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE admin_users (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  email          text NOT NULL UNIQUE,              -- stored lower-cased
  password_hash  text NOT NULL,                     -- Argon2id (NFR-SEC-03)
  failed_logins  smallint NOT NULL DEFAULT 0,
  locked_until   timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  id           bytea PRIMARY KEY,                  -- SHA-256 of the cookie token
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  user_id      uuid NOT NULL REFERENCES admin_users(id),
  csrf_token   text NOT NULL,
  expires_at   timestamptz NOT NULL,              -- idle 30 min, absolute 12 h
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TYPE api_key_scope AS ENUM ('ingest', 'admin');
CREATE TABLE api_keys (
  id            uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL,
  scope         api_key_scope NOT NULL,
  display_prefix text NOT NULL,                    -- e.g. "ml_ingest_7Hq2"
  key_hash      bytea NOT NULL UNIQUE,             -- SHA-256(full key) (NFR-SEC-02)
  expires_at    timestamptz,                       -- set on the old key during rotation (FR-TEN-05)
  revoked_at    timestamptz,
  last_used_at  timestamptz,                       -- updated at most once per minute
  created_by    uuid REFERENCES admin_users(id),
  created_at    timestamptz NOT NULL DEFAULT now()
);

-- tenants has no tenant_id column: a tenant sees its own row (policy on id).
SELECT enable_tenant_rls('tenants', 'id');
SELECT enable_tenant_rls('admin_users');
SELECT enable_tenant_rls('sessions');
SELECT enable_tenant_rls('api_keys');

GRANT SELECT, INSERT, UPDATE         ON tenants, admin_users, api_keys TO meterline_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON sessions                   TO meterline_app;

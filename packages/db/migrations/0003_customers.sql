-- LLD 1 §3.2 Customers

CREATE TYPE customer_status AS ENUM ('active', 'archived');
CREATE TABLE customers (
  id                     uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id              uuid NOT NULL REFERENCES tenants(id),
  external_id            text NOT NULL CHECK (length(external_id) BETWEEN 1 AND 255),
  name                   text,
  email                  text,
  billing_address        jsonb,
  stripe_customer_id     text UNIQUE,
  default_payment_method text,
  status                 customer_status NOT NULL DEFAULT 'active',
  pii_erased_at          timestamptz,              -- FR-CUS-06: name/email/address set to NULL
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, external_id)                  -- FR-CUS-01/02 (upsert target)
);

-- LLD 1 §4: FR-CUS-03 search
CREATE INDEX customers_name_trgm  ON customers USING gin (name gin_trgm_ops);
CREATE INDEX customers_email_trgm ON customers USING gin (email gin_trgm_ops);

SELECT enable_tenant_rls('customers');
GRANT SELECT, INSERT, UPDATE ON customers TO meterline_app;

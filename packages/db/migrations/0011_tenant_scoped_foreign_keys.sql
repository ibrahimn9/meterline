-- ADR-014: foreign keys between tenant tables include tenant_id.
-- Foreign-key checks bypass row-level security, so a single-column key let tenant A's row point at
-- tenant B's customer, invoice or plan as long as A knew the id. With (tenant_id, x_id) →
-- parent (tenant_id, id) the database refuses any cross-tenant reference.

-- Each referenced parent gets a (tenant_id, id) key. id alone stays the primary key.
ALTER TABLE admin_users        ADD CONSTRAINT admin_users_tenant_id_id_key        UNIQUE (tenant_id, id);
ALTER TABLE customers          ADD CONSTRAINT customers_tenant_id_id_key          UNIQUE (tenant_id, id);
ALTER TABLE metrics            ADD CONSTRAINT metrics_tenant_id_id_key            UNIQUE (tenant_id, id);
ALTER TABLE metric_versions    ADD CONSTRAINT metric_versions_tenant_id_id_key    UNIQUE (tenant_id, id);
ALTER TABLE plans              ADD CONSTRAINT plans_tenant_id_id_key              UNIQUE (tenant_id, id);
ALTER TABLE plan_versions      ADD CONSTRAINT plan_versions_tenant_id_id_key      UNIQUE (tenant_id, id);
ALTER TABLE charges            ADD CONSTRAINT charges_tenant_id_id_key            UNIQUE (tenant_id, id);
ALTER TABLE subscriptions      ADD CONSTRAINT subscriptions_tenant_id_id_key      UNIQUE (tenant_id, id);
ALTER TABLE invoices           ADD CONSTRAINT invoices_tenant_id_id_key           UNIQUE (tenant_id, id);
ALTER TABLE invoice_lines      ADD CONSTRAINT invoice_lines_tenant_id_id_key      UNIQUE (tenant_id, id);
ALTER TABLE webhook_endpoints  ADD CONSTRAINT webhook_endpoints_tenant_id_id_key  UNIQUE (tenant_id, id);
ALTER TABLE webhook_messages   ADD CONSTRAINT webhook_messages_tenant_id_id_key   UNIQUE (tenant_id, id);
ALTER TABLE webhook_deliveries ADD CONSTRAINT webhook_deliveries_tenant_id_id_key UNIQUE (tenant_id, id);

-- Replaces the single-column key child(col) → parent(id), keeping its name. STRICT: fails unless
-- exactly one such key exists, so a typo cannot silently skip one.
CREATE FUNCTION pg_temp.tenant_scoped_fk(child regclass, col name, parent regclass)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  fk name;
BEGIN
  SELECT c.conname INTO STRICT fk
  FROM pg_constraint c
  JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
  WHERE c.contype = 'f' AND c.conrelid = child AND c.confrelid = parent
    AND array_length(c.conkey, 1) = 1 AND a.attname = col;
  EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I', child, fk);
  -- MATCH SIMPLE (the default): a NULL in col (e.g. created_by) means "no reference", as before.
  EXECUTE format('ALTER TABLE %s ADD CONSTRAINT %I FOREIGN KEY (tenant_id, %I) REFERENCES %s (tenant_id, id)',
                 child, fk, col, parent);
END $$;

SELECT pg_temp.tenant_scoped_fk(child, col, parent) FROM (VALUES
  ('sessions'::regclass,                 'user_id'::name,           'admin_users'::regclass),
  ('api_keys',                           'created_by',              'admin_users'),
  ('credit_notes',                       'created_by',              'admin_users'),
  ('metric_versions',                    'metric_id',               'metrics'),
  ('plan_versions',                      'plan_id',                 'plans'),
  ('charges',                            'plan_version_id',         'plan_versions'),
  ('charges',                            'metric_version_id',       'metric_versions'),
  ('subscriptions',                      'customer_id',             'customers'),
  ('subscriptions',                      'plan_version_id',         'plan_versions'),
  ('invoices',                           'customer_id',             'customers'),
  ('invoices',                           'subscription_id',         'subscriptions'),
  ('invoices',                           'plan_version_id',         'plan_versions'),
  ('invoice_lines',                      'invoice_id',              'invoices'),
  ('invoice_lines',                      'adjusts_invoice_id',      'invoices'),
  ('invoice_lines',                      'charge_id',               'charges'),
  ('invoice_lines',                      'metric_version_id',       'metric_versions'),
  ('usage_snapshots',                    'invoice_line_id',         'invoice_lines'),
  ('credit_notes',                       'invoice_id',              'invoices'),
  ('payment_attempts',                   'invoice_id',              'invoices'),
  ('webhook_endpoint_secrets',           'endpoint_id',             'webhook_endpoints'),
  ('webhook_deliveries',                 'message_id',              'webhook_messages'),
  ('webhook_deliveries',                 'endpoint_id',             'webhook_endpoints'),
  ('webhook_attempts',                   'delivery_id',             'webhook_deliveries')
) AS fks(child, col, parent);

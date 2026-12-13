-- ADR-029, FR-SUB-06 (v1.1): the plan a subscription moves to when its current, shortened period
-- is closed. NULL when no change is pending.
ALTER TABLE subscriptions ADD COLUMN next_plan_version_id uuid;
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_next_plan_version_id_fkey
  FOREIGN KEY (tenant_id, next_plan_version_id) REFERENCES plan_versions (tenant_id, id);
ALTER TABLE subscriptions ADD CONSTRAINT subscriptions_next_plan_differs
  CHECK (next_plan_version_id IS NULL OR next_plan_version_id <> plan_version_id);

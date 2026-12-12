-- FR-UI-06: the ingestion overview counts a tenant's deduplicated retries in a time window.
-- Without an index that reads every registry row of the tenant. Partial, because only events
-- that were ever retried have last_duplicate_at, so the index stays small (LLD 6 as-built note).
CREATE INDEX event_registry_duplicates
  ON event_registry (tenant_id, last_duplicate_at)
  WHERE last_duplicate_at IS NOT NULL;

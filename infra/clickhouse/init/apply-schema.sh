#!/bin/bash
# Run by the ClickHouse image on a fresh data volume. Its *.sql handling uses the `default`
# database, so the schema files are applied here to $CLICKHOUSE_DB instead.
set -euo pipefail
for f in /meterline-schema/*.sql; do
  echo "applying $f to $CLICKHOUSE_DB"
  clickhouse-client --host 127.0.0.1 -u "$CLICKHOUSE_USER" --password "$CLICKHOUSE_PASSWORD" \
    --database "$CLICKHOUSE_DB" --multiquery < "$f"
done

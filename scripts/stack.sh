#!/bin/sh
# Dev stack helper behind `pnpm stack:up` / `pnpm stack:down`.
set -eu
cd "$(dirname "$0")/../infra/compose"

if [ ! -f .env ]; then
  cp .env.example .env
  echo "Created infra/compose/.env from .env.example"
fi

# STACK_LIMITS=vps lays the HLD §5 load-test memory limits over the dev ones (vps-limits.yml).
if [ "${STACK_LIMITS:-dev}" = vps ]; then
  export COMPOSE_FILE=docker-compose.yml:vps-limits.yml
fi

case "${1:-}" in
  up)
    docker compose up -d --wait postgres clickhouse redpanda redis
    docker compose run --rm redpanda-init
    ;;
  down)
    # Volumes are kept; `docker compose down -v` in infra/compose wipes them.
    docker compose down
    ;;
  *)
    echo "usage: stack.sh up|down" >&2
    exit 2
    ;;
esac

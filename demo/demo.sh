#!/bin/sh
# The local demo (demo/README.md) on its own compose project, so its volumes are never the dev
# stack's. Uses the dev stack's ports: run `pnpm stack:down` first.
#   sh demo/demo.sh up      fresh stack, services, seed and 80 s of live traffic
#   sh demo/demo.sh shots   screenshots of every screen into demo/data/screens
#   sh demo/demo.sh down    stops the services and deletes the demo's volumes
set -eu
cd "$(dirname "$0")/.."
export COMPOSE_PROJECT_NAME=meterline-demo
ENV_FILE=--env-file=infra/compose/.env
RUN=demo/data/run
mkdir -p "$RUN"

stop_services() {
  for pid in "$RUN"/*.pid; do
    [ -f "$pid" ] || continue
    kill "$(cat "$pid")" 2>/dev/null || true
    rm -f "$pid"
  done
}

start() { # name, port
  PORT=$2 LOG_LEVEL=warn nohup node "$ENV_FILE" "apps/$1/dist/main.js" >"$RUN/$1.log" 2>&1 &
  echo $! >"$RUN/$1.pid"
}

ready() { # url
  for _ in $(seq 60); do
    curl -fs -o /dev/null "$1" && return 0
    sleep 1
  done
  echo "not ready: $1 (logs in $RUN)" >&2
  return 1
}

down() {
  stop_services
  (cd infra/compose && docker compose down -v)
}

case "${1:-}" in
  up)
    down
    pnpm stack:up
    pnpm db:migrate
    pnpm build
    start ingest 3000
    start sink 3001
    start api 3002
    (
      cd apps/dashboard
      VITE_PUBLIC_API_URL=https://api.meterline.example \
        nohup node node_modules/vite/bin/vite.js --port 5173 --strictPort >"../../$RUN/dashboard.log" 2>&1 &
      echo $! >"../../$RUN/dashboard.pid"
    )
    ready http://localhost:3000/health/ready
    ready http://localhost:3001/health/ready
    ready http://localhost:3002/health/ready
    ready http://localhost:5173/
    node "$ENV_FILE" demo/src/seed.ts
    node "$ENV_FILE" demo/src/live.ts --seconds "${LIVE_SECONDS:-80}"
    echo "Dashboard: http://localhost:5173 (sign-in in demo/data/state.json)"
    ;;
  shots) node "$ENV_FILE" demo/src/screenshots.ts ;;
  down) down ;;
  *)
    echo "usage: demo.sh up|shots|down" >&2
    exit 2
    ;;
esac

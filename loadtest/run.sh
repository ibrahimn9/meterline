#!/bin/sh
# Runs one k6 scenario from loadtest/k6 in the pinned k6 image (nothing installed on the machine),
# against the services on the host. Needs loadtest/data/fixture.json (node loadtest/src/fixture.ts).
#   sh loadtest/run.sh ingest_sustained [extra k6 args, e.g. -e DURATION=15m]
set -eu
cd "$(dirname "$0")"
scenario="$1"
shift
mkdir -p results
stamp="$(date -u +%Y%m%dT%H%M%SZ)"
exec docker run --rm --network host --user "$(id -u):$(id -g)" \
  -v "$PWD/k6:/scripts:ro" -v "$PWD/data:/data:ro" -v "$PWD/results:/results" \
  -e RUN="$stamp" \
  grafana/k6:2.4.0 run --quiet \
  --summary-export "/results/${scenario}-${stamp}.json" \
  "$@" "/scripts/${scenario}.js"

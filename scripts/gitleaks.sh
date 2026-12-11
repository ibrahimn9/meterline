#!/bin/sh
# Secrets scan of the whole git history (tech spec §4, §7; NFR-SEC-07). Runs the pinned gitleaks
# image so nothing is installed on the machine; CI runs the same command.
set -eu
cd "$(dirname "$0")/.."
exec docker run --rm --user "$(id -u):$(id -g)" -v "$PWD:/repo:ro" -w /repo \
  zricethezav/gitleaks:v8.30.1 git /repo --redact --no-banner --exit-code 1

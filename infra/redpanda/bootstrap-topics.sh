#!/bin/bash
# Creates the Meterline topics (ADR-005). Safe to run again: existing topics are left alone.
set -euo pipefail

create() {
  local topic=$1 partitions=$2 retention_ms=$3
  if rpk topic describe "$topic" >/dev/null 2>&1; then
    echo "topic $topic exists"
  else
    rpk topic create "$topic" --partitions "$partitions" --replicas 1 \
      --topic-config "retention.ms=$retention_ms" --topic-config cleanup.policy=delete
  fi
}

create events.raw.v1 12 604800000   # 7 days
create events.dlq.v1 1 2592000000   # 30 days
# LLD 2 §2 names the topic but not its size: rejections are low volume, 3 partitions, 7 days.
create ingest.rejections.v1 3 604800000
rpk topic list

#!/usr/bin/env bash
# Calls the healthcheck RPC on a running local stack and fails unless it reports ok.
set -euo pipefail

HOST="${NAKAMA_HOST:-http://127.0.0.1:7350}"
HTTP_KEY="${NAKAMA_HTTP_KEY:-defaulthttpkey}"

response=$(curl -fsS --noproxy "*" -X POST "${HOST}/v2/rpc/healthcheck?http_key=${HTTP_KEY}&unwrap" \
  -H 'Content-Type: application/json' -d '{}')
echo "healthcheck: ${response}"

echo "${response}" | grep -q '"ok":true' || { echo "healthcheck did not report ok" >&2; exit 1; }
echo "${response}" | grep -q '"db":"ok"' || { echo "database check failed" >&2; exit 1; }

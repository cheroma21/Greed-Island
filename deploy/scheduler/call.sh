#!/bin/sh
# Calls one server-to-server RPC and logs the result.
set -eu
rpc="$1"
echo "$(date -u +%FT%TZ) calling $rpc"
wget -qO- --header='Content-Type: application/json' --post-data='{}' \
  "${NAKAMA_URL}/v2/rpc/${rpc}?http_key=${NAKAMA_HTTP_KEY}&unwrap"
echo

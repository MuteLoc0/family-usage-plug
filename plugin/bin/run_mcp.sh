#!/bin/sh
set -eu
bin_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
. "$bin_dir/node_path.sh"
if node_bin=$(find_node); then
  exec "$node_bin" "$bin_dir/mcp_server.mjs"
fi
printf '%s\n' 'Node.js 18+ is required for agy-family-usage.' >&2
exit 1

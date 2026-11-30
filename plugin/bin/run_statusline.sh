#!/bin/sh
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
. "$root/bin/node_path.sh"
if node_bin=$(find_node); then
  exec "$node_bin" "$root/bin/statusline.mjs"
fi

#!/bin/sh
root=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
if [ -n "$root" ]; then
  . "$root/bin/node_path.sh"
  if node_bin=$(find_node); then
    exec "$node_bin" "$root/hooks/tracker.mjs" "$@"
  fi
fi
printf '{}\n'

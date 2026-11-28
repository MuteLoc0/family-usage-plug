find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return
  fi
  node_home=${HOME:-}
  for candidate in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node "$node_home/.local/bin/node" "${VOLTA_HOME:-$node_home/.volta}/bin/node"; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  for candidate in "${NVM_DIR:-$node_home/.nvm}"/versions/node/*/bin/node; do
    if [ -x "$candidate" ]; then
      printf '%s\n' "$candidate"
      return
    fi
  done
  return 1
}

#!/bin/sh
set -e

# Sereus Cadre Node Entrypoint Script
# Handles enrollment, configuration generation, and node startup

DATA_DIR="${DATA_DIR:-/data}"
CADRE_CONFIG_FILE="${CADRE_CONFIG_FILE:-$DATA_DIR/cadre.yaml}"

# These two MUST be exported, not merely assigned: POSIX `sh` does not export a
# variable that was not already in the environment, so a plain assignment is
# invisible to the `exec node ... start` child below. The CLI reads both through
# ENV_MAPPINGS (CADRE_KEY_FILE -> identity.keyFile, CADRE_NODE_STATE_DIR ->
# nodeState.dir), and applyEnvironmentOverrides re-applies them over the loaded
# config on EVERY start — which makes the env value the authoritative source and
# also repairs containers whose cadre.yaml was generated before the identity
# block was written. Without the export the node silently generates a fresh
# libp2p keypair on every restart and its cadre stops recognising it.
export CADRE_KEY_FILE="${CADRE_KEY_FILE:-$DATA_DIR/cadre-peer.key}"
# Node-local stores (bootstrap-peer store, trusted-owner anchor) stay on the
# durable volume even if an operator points CADRE_CONFIG_FILE elsewhere.
export CADRE_NODE_STATE_DIR="${CADRE_NODE_STATE_DIR:-$DATA_DIR}"

log() {
  echo "[entrypoint] $1"
}

error() {
  echo "[entrypoint] ERROR: $1" >&2
  exit 1
}

# The controlNetwork.bootstrapNodes entry. An empty or unset CADRE_BOOTSTRAP_NODES
# writes `[]`, a node with no one to dial that waits to be dialed (a cadre's
# founding node, or a provider container a phone dials); a bare `bootstrapNodes:`
# would be YAML null, which the CLI refuses.
bootstrap_nodes_yaml() {
  if [ -z "$CADRE_BOOTSTRAP_NODES" ]; then
    echo "  bootstrapNodes: []"
    return
  fi
  echo "  bootstrapNodes:"
  echo "$CADRE_BOOTSTRAP_NODES" | tr ',' '\n' | while read -r node; do
    [ -n "$node" ] && echo "    - \"$node\""
  done
}

# Generate configuration file from environment variables if it doesn't exist
generate_config() {
  log "Generating configuration from environment variables..."
  
  # Validate required variables
  if [ -z "$CADRE_PARTY_ID" ]; then
    error "CADRE_PARTY_ID is required"
  fi

  # Create YAML configuration
  cat > "$CADRE_CONFIG_FILE" << EOF
# Auto-generated cadre configuration
# Generated at: $(date -u +"%Y-%m-%dT%H:%M:%SZ")

controlNetwork:
  partyId: "${CADRE_PARTY_ID}"
$(bootstrap_nodes_yaml)

nodeClass: ${CADRE_NODE_CLASS:-server}

storage:
  type: ${CADRE_STORAGE_TYPE:-file}
  path: ${CADRE_STORAGE_PATH:-$DATA_DIR/storage}
EOF

  # Add the storage allotment if specified
  if [ -n "$CADRE_STORAGE_ALLOTMENT" ]; then
    echo "  allotmentBytes: $CADRE_STORAGE_ALLOTMENT" >> "$CADRE_CONFIG_FILE"
  fi

  # Add network configuration
  cat >> "$CADRE_CONFIG_FILE" << EOF

network:
EOF

  if [ -n "$CADRE_LISTEN_ADDRS" ]; then
    echo "  listenAddrs:" >> "$CADRE_CONFIG_FILE"
    echo "$CADRE_LISTEN_ADDRS" | tr ',' '\n' | while read -r addr; do
      [ -n "$addr" ] && echo "    - \"$addr\"" >> "$CADRE_CONFIG_FILE"
    done
  fi

  if [ -n "$CADRE_ANNOUNCE_ADDRS" ]; then
    echo "  announceAddrs:" >> "$CADRE_CONFIG_FILE"
    echo "$CADRE_ANNOUNCE_ADDRS" | tr ',' '\n' | while read -r addr; do
      [ -n "$addr" ] && echo "    - \"$addr\"" >> "$CADRE_CONFIG_FILE"
    done
  fi

  if [ -n "$CADRE_APPEND_ANNOUNCE_ADDRS" ]; then
    echo "  appendAnnounceAddrs:" >> "$CADRE_CONFIG_FILE"
    echo "$CADRE_APPEND_ANNOUNCE_ADDRS" | tr ',' '\n' | while read -r addr; do
      [ -n "$addr" ] && echo "    - \"$addr\"" >> "$CADRE_CONFIG_FILE"
    done
  fi

  if [ -n "$CADRE_RELAY_ADDRS" ]; then
    echo "  relayAddrs:" >> "$CADRE_CONFIG_FILE"
    echo "$CADRE_RELAY_ADDRS" | tr ',' '\n' | while read -r addr; do
      [ -n "$addr" ] && echo "    - \"$addr\"" >> "$CADRE_CONFIG_FILE"
    done
  fi

  # Add hibernation configuration
  cat >> "$CADRE_CONFIG_FILE" << EOF

hibernation:
  enabled: ${CADRE_HIBERNATION_ENABLED:-false}
  defaultLatencyHint: ${CADRE_LATENCY_HINT:-interactive}

strandWatchInterval: ${CADRE_STRAND_WATCH_INTERVAL:-300000}
EOF

  # Add strand filter if specified.
  # Accepts bare `all`/`none`, or a JSON object for the sApp/strand forms, e.g.
  # CADRE_STRAND_FILTER='{"sAppId":"myapp"}' or '{"strandId":"<id>"}'. JSON
  # object syntax is valid YAML flow, so the verbatim write below stays
  # parseable. The env override is the authoritative source at startup (the CLI
  # re-applies CADRE_STRAND_FILTER over the loaded config), so this write only
  # mirrors the effective config into the file for debugging.
  if [ -n "$CADRE_STRAND_FILTER" ]; then
    echo "" >> "$CADRE_CONFIG_FILE"
    echo "strandFilter: $CADRE_STRAND_FILTER" >> "$CADRE_CONFIG_FILE"
  fi

  # Mirror the identity into the config for debugging. `create_identity` runs
  # BEFORE this function, so the key file exists by now; the exported
  # CADRE_KEY_FILE env var above remains the authoritative source at startup
  # (the CLI re-applies it over the loaded config), so this block only records
  # the effective value.
  if [ -f "$CADRE_KEY_FILE" ]; then
    cat >> "$CADRE_CONFIG_FILE" << EOF

identity:
  keyFile: $CADRE_KEY_FILE
EOF
  fi

  log "Configuration written to $CADRE_CONFIG_FILE"
}

# Create peer identity if it doesn't exist
create_identity() {
  if [ ! -f "$CADRE_KEY_FILE" ]; then
    log "Creating new peer identity..."
    node /app/packages/cadre-cli/dist/bin/cadre.js enroll create \
      --output "$(dirname "$CADRE_KEY_FILE")" \
      --name "$(basename "$CADRE_KEY_FILE" .key)"
    log "Peer identity created at $CADRE_KEY_FILE"
  else
    log "Using existing peer identity from $CADRE_KEY_FILE"
  fi
}

# Ensure data directories exist
mkdir -p "$DATA_DIR"
mkdir -p "${CADRE_STORAGE_PATH:-$DATA_DIR/storage}"

# Create the identity BEFORE generating the config: generate_config writes the
# `identity:` block only when the key file already exists, and it runs at most
# once (guarded on the config being absent), so a config generated ahead of the
# key would never gain the block on any later start.
create_identity

# Generate config if it doesn't exist
if [ ! -f "$CADRE_CONFIG_FILE" ]; then
  generate_config
fi

# Handle commands
case "$1" in
  start)
    # Surfaced in `docker logs` so a regression in the identity wiring is
    # visible rather than silent (a node that re-keys on restart loses its
    # place in its cadre).
    log "Identity key: $CADRE_KEY_FILE; node state dir: $CADRE_NODE_STATE_DIR"
    log "Starting cadre node..."
    exec node /app/packages/cadre-cli/dist/bin/cadre.js start \
      -c "$CADRE_CONFIG_FILE" \
      ${CADRE_DEBUG:+--debug}
    ;;
  status)
    exec node /app/packages/cadre-cli/dist/bin/cadre.js status \
      -c "$CADRE_CONFIG_FILE"
    ;;
  strands)
    exec node /app/packages/cadre-cli/dist/bin/cadre.js strands \
      -c "$CADRE_CONFIG_FILE"
    ;;
  shell)
    exec /bin/sh
    ;;
  *)
    # Pass through to node
    exec node /app/packages/cadre-cli/dist/bin/cadre.js "$@"
    ;;
esac


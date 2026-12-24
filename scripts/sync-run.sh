#!/usr/bin/env bash
# Runs Obsidian Headless Sync in download-only mirror mode and stamps every "Fully synced"
# line (the client re-checks every 30 s) into /data/state/last-sync, which status.json
# reports as lastSyncAt. mirror-remote only downloads and reverts local changes, so this
# service can never push into the vault.
set -uo pipefail
VAULT_DIR="${VAULT_DIR:-/data/vault}"
STATE_DIR="${STATE_DIR:-/data/state}"
mkdir -p "$STATE_DIR"

# Re-assert the settings on every start so a drifted config cannot become bidirectional.
# The viewer shows everything: no excluded folders (only Obsidian's own .obsidian/.trash stay out).
ob sync-config --path "$VAULT_DIR" --mode mirror-remote \
  --excluded-folders "${SYNC_EXCLUDED_FOLDERS:-}" \
  --file-types "${SYNC_FILE_TYPES:-image,audio,video,pdf,unsupported}" --json >/dev/null || {
  echo '{"level":"error","event":"sync_config_failed"}'
  exit 1
}

ob sync --continuous --path "$VAULT_DIR" 2>&1 | while IFS= read -r line; do
  printf '%s\n' "$line"
  case "$line" in
  *"Fully synced"*) date +%s >"$STATE_DIR/last-sync.new" && mv -f "$STATE_DIR/last-sync.new" "$STATE_DIR/last-sync" ;;
  esac
done
exit "${PIPESTATUS[0]}"

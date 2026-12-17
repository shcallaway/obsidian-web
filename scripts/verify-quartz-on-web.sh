#!/bin/bash
# Read the already-staged renderable corpus, never mutate the watched tree or the mirror.
set -euo pipefail
umask 077
run=${1:-}
[[ $run =~ ^[a-zA-Z0-9_-]{1,64}$ ]] || exit 2

# Keep diagnostic output private even on copy, build, or cleanup errors. Only the
# fixed events below and the verifier's aggregate stdout go to Railway logs.
exec 2>/dev/null
phase=setup
root=
cleanup() {
  local code=$?
  if [[ -n $root ]] && ! rm -rf -- "$root"; then
    phase=cleanup
    code=1
  fi
  if (( code == 0 )); then
    printf '{"event":"quartz_parity_passed","run":"%s"}\n' "$run"
  else
    printf '{"event":"quartz_parity_failed","run":"%s","phase":"%s","exitCode":%s}\n' "$run" "$phase" "$code"
  fi
  exit "$code"
}

# Claim once per run ID, including across restarts. This directory holds no vault data.
state=${STATE_DIR:-${DATA_DIR:-/data}/state}
if ! mkdir -- "$state/quartz-parity-$run"; then
  [[ -d $state/quartz-parity-$run ]] && exit 0
  printf '{"event":"quartz_parity_failed","run":"%s","phase":"claim"}\n' "$run"
  exit 1
fi
trap cleanup EXIT
trap 'exit 143' TERM INT
printf '{"event":"quartz_parity_started","run":"%s"}\n' "$run"

data=${DATA_DIR:-/data}
status=${STATUS_DIR:-$data/status}/status.json
staged=${WORK_DIR:-$data/work}/content
quartz=${QUARTZ_DIR:-/opt/quartz}
stock_originals=${QUARTZ_STOCK_ORIGINALS_DIR:-/opt/quartz-stock-originals}
app=${APP_DIR:-/opt/obsidian-web}
root=$(mktemp -d /tmp/obsidian-web-parity.XXXXXXXX)
mkdir -- "$root/content"

# Wait for a fresh serving status and a stable copy (including mtimes and bytes).
# Never follow snapshot symlinks. Both builds get the same private staging path.
phase=snapshot
started=$(date +%s)
serving_build() {
  node -e 'const s = JSON.parse(require("node:fs").readFileSync(process.argv[1])); if (s.state !== "serving" || !(Date.parse(s.lastCheckedAt) >= Number(process.argv[2]) * 1000) || !s.build?.name) process.exit(1); console.log(s.build.name)' "$status" "$started"
}
deadline=$((SECONDS + 20 * 60))
copied=0
while (( SECONDS < deadline )); do
  if [[ -f $staged/index.md && -f $status ]] &&
    before=$(serving_build) &&
    timeout 90s rsync -rlt --delete --modify-window=-1 -- "$staged/" "$root/content/" &&
    links=$(find "$root/content" -type l -print -quit) && [[ -z $links ]] &&
    drift=$(timeout 90s rsync -rltcni --delete --modify-window=-1 -- "$staged/" "$root/content/") && [[ -z $drift ]] &&
    after=$(serving_build) && [[ $before == "$after" && -f $root/content/index.md ]]; then
    copied=1
    break
  fi
  sleep 10
done
(( copied == 1 ))

phase=prepare
# Keep dev files/dependencies pinned, and copy the actual rendered production
# overlay to both trees. All Quartz caches and generated files stay in /tmp.
cp -a --reflink=auto -- "$quartz" "$root/patched"
cp -a --reflink=auto -- "$root/patched" "$root/stock"
cp -a -- "$stock_originals/." "$root/stock/"
mkdir -- "$root/home" "$root/tmp"
phase=verify
cd "$root"
# Do not pass production secrets to a verification process.
timeout --kill-after=10s 90m env -i PATH="$PATH" HOME="$root/home" TMPDIR="$root/tmp" TZ="${TZ:-UTC}" \
  QUARTZ_PARITY_LOG_SLUGS="${QUARTZ_PARITY_LOG_SLUGS:-0}" \
  node "$app/scripts/verify-quartz-publish.mjs" "$root/stock" "$root/patched" "$root/content" |
  while IFS= read -r stats; do
    printf '{"event":"quartz_parity_result","run":"%s","stats":%s}\n' "$run" "$stats"
  done

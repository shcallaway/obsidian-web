#!/bin/sh
# Tailnet sidecar for obsidian-web. Derived from mcp-kit's tailnet-sidecar/entrypoint.sh:
# joins one tailnet as a tagged node and serves https://<hostname>.<tailnet>.ts.net/ by
# proxying to UPSTREAM (normally the app's Railway private address). It supervises itself:
# any unrecoverable state exits non-zero so Railway's restart policy restarts the container.
#
# Serves only the node's ts.net name, https://obsidian.<tailnet>.ts.net (the `<tailnet>.ts.net`
# part is the TS_TAILNET_SUFFIX convention; nothing here hardcodes it) with `tailscale serve --https`.
# The old pretty name (obsidian.internal.sherwoodcallaway.com) belonged to the tailnet edge, which is
# retired with the `.internal` convention (exposure migration v3). The node name `obsidian` is the
# web node; the MCP node is `obsidian-mcp` and is not touched by this repo.
#
# Never re-register under a new name (obsidian-1 incident, 2026-12-07). A restart reads the saved
# node from the volume and must NOT log in again: a fresh login with the auth key creates a new
# machine, and while the old `obsidian` machine still exists the control plane names it obsidian-1,
# which breaks obsidian.shcallaway.link (it redirects to obsidian.<tailnet>.ts.net). So:
#   - `tailscaled` answers with NoState for a moment while it loads its state; that is "not loaded
#     yet", never "needs login". We wait for a settled state before deciding anything.
#   - A failed `tailscale up` is retried in this process (tailscaled keeps running, same state dir);
#     it never exits and restarts the container on one failed attempt. A fatal exit stops tailscaled
#     cleanly first so the state file is not cut off mid-write.
#   - The auth key is used only when the settled state is NeedsLogin (after a grace period for a
#     transient control-plane error with a saved node).
#   - The node's own name is checked against TS_HOSTNAME after login and on every poll. A different
#     name is logged as an ERROR; if it lasts TS_NAME_GRACE_SECONDS the container exits non-zero.
#     Fix: delete the stale machine in the Tailscale admin console and rename the new one; the
#     sidecar notices the rename by itself and re-applies `tailscale serve` for the new name.
# A tailnet rename changes the MagicDNS name by itself: the node keeps its state on the volume and
# `tailscale serve` re-issues the cert for the new name. No change needed here.
#
# Env:
#   TS_AUTHKEY            required on first start: an OAuth client secret
#                         (tskey-client-...), or an auth key. For an OAuth
#                         client "?preauthorized=true" is appended if absent.
#                         Not needed again once the state volume has the node.
#   TS_HOSTNAME           required: the node name, e.g. bing-webmaster
#   UPSTREAM              required: where to proxy, host:port or a URL,
#                         e.g. api.railway.internal:8080 (http:// assumed)
#   TS_TAGS               default tag:mcp-server
#   TS_STATE_DIR          default /var/lib/tailscale (mount the volume here)
#   TS_HTTPS_PORT         default 443
#   TS_UNHEALTHY_SECONDS  default 120: tolerated time without a Running node
#                         and a configured serve before exiting
#   TS_UP_ATTEMPTS        default 12: `tailscale up` tries (TS_UP_RETRY_SECONDS
#                         apart, default 10) on the SAME running tailscaled and
#                         state dir before giving up and exiting
#   TS_NAME_LOG_SECONDS   default 300: heartbeat `name-check ok <fqdn>` log line
#                         (the alerts gate reads it through Railway logs)
#   TS_NAME_GRACE_SECONDS default 120: how long the node may carry a name other
#                         than TS_HOSTNAME (e.g. obsidian-1) before exiting
#                         non-zero, so Railway shows the deploy as crashed
#   TS_EXTRA_ARGS         extra `tailscale up` flags
set -eu

log() { printf '[tailnet-sidecar] %s\n' "$*"; }
tailscaled_pid=""
# Exit non-zero (Railway restarts the container) but stop tailscaled first, so its state file is
# flushed instead of cut off when the container's main process exits.
die() {
  log "fatal: $*"
  if [ -n "$tailscaled_pid" ]; then
    kill "$tailscaled_pid" 2>/dev/null || true
    wait "$tailscaled_pid" 2>/dev/null || true
  fi
  exit 1
}

: "${TS_HOSTNAME:?TS_HOSTNAME is required}"
: "${UPSTREAM:?UPSTREAM is required (host:port)}"
TS_TAGS="${TS_TAGS:-tag:mcp-server}"
TS_STATE_DIR="${TS_STATE_DIR:-/var/lib/tailscale}"
TS_HTTPS_PORT="${TS_HTTPS_PORT:-443}"
TS_UNHEALTHY_SECONDS="${TS_UNHEALTHY_SECONDS:-120}"
TS_SOCKET="${TS_SOCKET:-/var/run/tailscale/tailscaled.sock}"
TS_POLL_SECONDS="${TS_POLL_SECONDS:-5}"
TS_TAILSCALED="${TS_TAILSCALED:-tailscaled}"
TS_CLI="${TS_CLI:-tailscale}"
TS_UP_ATTEMPTS="${TS_UP_ATTEMPTS:-12}"
TS_NAME_LOG_SECONDS="${TS_NAME_LOG_SECONDS:-300}"
TS_UP_RETRY_SECONDS="${TS_UP_RETRY_SECONDS:-10}"
TS_NAME_GRACE_SECONDS="${TS_NAME_GRACE_SECONDS:-120}"
TS_RELOGIN_GRACE_SECONDS="${TS_RELOGIN_GRACE_SECONDS:-60}"

case "$UPSTREAM" in
  *://*) target="$UPSTREAM" ;;
  *) target="http://$UPSTREAM" ;;
esac
case "$target" in
  http://*|https://*|https+insecure://*) ;;
  *) die "UPSTREAM must be host:port or an http(s):// URL" ;;
esac

mkdir -p "$TS_STATE_DIR" "$(dirname "$TS_SOCKET")"
# Remove the retired custom-domain cert state (lego account, acme-dns credentials, Caddy data).
rm -rf "$TS_STATE_DIR/lego" "$TS_STATE_DIR/caddy-data" "$TS_STATE_DIR/caddy"
rm -f "$TS_SOCKET"

ts() { "$TS_CLI" --socket="$TS_SOCKET" "$@"; }

# BackendState from `tailscale status --json` without jq.
backend_state() {
  ts status --json 2>/dev/null |
    sed -n 's/^[[:space:]]*"BackendState":[[:space:]]*"\([A-Za-z]*\)".*/\1/p' |
    head -n 1
}

"$TS_TAILSCALED" \
  --tun=userspace-networking \
  --state="$TS_STATE_DIR/tailscaled.state" \
  --socket="$TS_SOCKET" &
tailscaled_pid=$!

stop() {
  log "stopping"
  kill "$tailscaled_pid" 2>/dev/null || true
  wait "$tailscaled_pid" 2>/dev/null || true
}
trap 'stop; exit 0' TERM INT

alive() { kill -0 "$tailscaled_pid" 2>/dev/null; }

# Wait for the daemon's socket to answer.
waited=0
until [ -n "$(backend_state)" ]; do
  alive || die "tailscaled exited during startup"
  [ "$waited" -lt 30 ] || die "tailscaled did not answer within 30s"
  sleep 1
  waited=$((waited + 1))
done

# `tailscaled` answers with NoState (or nothing) until it has loaded its state; wait for a real one.
settle_state() {
  settled=0
  while [ "$settled" -lt 30 ]; do
    st="$(backend_state)"
    case "$st" in ""|NoState) ;; *) printf '%s' "$st"; return 0 ;; esac
    alive || return 1
    sleep 1
    settled=$((settled + 1))
  done
  printf '%s' "$(backend_state)"
}

# This node's own MagicDNS name (no trailing dot), e.g. obsidian.siamese-chromatic.ts.net, and its
# first label. Both come from one `status` call per poll (--peers=false keeps it small).
self_fqdn() {
  ts status --json --peers=false 2>/dev/null |
    sed -n 's/^[[:space:]]*"DNSName":[[:space:]]*"\([^"]*\)\.".*/\1/p' |
    head -n 1
}
want_label="$(printf '%s' "$TS_HOSTNAME" | tr '[:upper:]' '[:lower:]')"
label_of() { printf '%s' "${1%%.*}"; }

had_state_file=no
[ -s "$TS_STATE_DIR/tailscaled.state" ] && had_state_file=yes
state="$(settle_state)" || die "tailscaled exited during startup"
log "backend state at start: ${state:-unknown} (saved node state on the volume: $had_state_file)"

up_args="--hostname=$TS_HOSTNAME --advertise-tags=$TS_TAGS --accept-dns=false --accept-routes=false --timeout=60s"
login_key() {
  key="$TS_AUTHKEY"
  case "$key" in
    tskey-client-*)
      case "$key" in *preauthorized=*) ;; *) key="${key}?preauthorized=true" ;; esac
      ;;
  esac
  printf '%s' "$key"
}

# Bring the node up, retrying on the same tailscaled and state dir. A saved node re-applies its flags
# without a key. The auth key is used only when the node is settled in NeedsLogin; with a saved node
# on the volume we first give a transient control-plane error (fetch control key / context canceled)
# TS_RELOGIN_GRACE_SECONDS to clear, because a fresh login registers a NEW machine (obsidian-1).
fresh_login=0
attempt=1
while :; do
  alive || die "tailscaled exited during tailscale up"
  st="$(backend_state)"
  if [ "$st" = "NeedsLogin" ] && [ "$had_state_file" = yes ] && [ "$fresh_login" = 0 ]; then
    waited=0
    while [ "$waited" -lt "$TS_RELOGIN_GRACE_SECONDS" ] && [ "$(backend_state)" = "NeedsLogin" ]; do
      sleep 2
      waited=$((waited + 2))
    done
    st="$(backend_state)"
    [ "$st" != "NeedsLogin" ] || log "WARNING: saved node is logged out (NeedsLogin for ${TS_RELOGIN_GRACE_SECONDS}s): logging in again with the auth key will register a NEW machine"
  fi
  if [ "$st" = "NeedsLogin" ] || [ "$st" = "NoState" ] || [ -z "$st" ]; then
    [ -n "${TS_AUTHKEY:-}" ] || die "node needs login and TS_AUTHKEY is not set"
    fresh_login=1
    # shellcheck disable=SC2086
    ts up $up_args ${TS_EXTRA_ARGS:-} --auth-key="$(login_key)" && break
  else
    # shellcheck disable=SC2086
    ts up $up_args ${TS_EXTRA_ARGS:-} && break
  fi
  [ "$attempt" -lt "$TS_UP_ATTEMPTS" ] || die "tailscale up failed $TS_UP_ATTEMPTS times"
  log "tailscale up failed (try $attempt of $TS_UP_ATTEMPTS, backend state $st); retrying in ${TS_UP_RETRY_SECONDS}s on the same state"
  attempt=$((attempt + 1))
  sleep "$TS_UP_RETRY_SECONDS"
done
[ "$fresh_login" = 0 ] || log "logged in with the auth key (fresh login; this registered a new machine)"
log "node name: $(self_fqdn)"
if [ "$(label_of "$(self_fqdn)")" != "$want_label" ]; then
  log "name-check ERROR: node is named '$(label_of "$(self_fqdn)")', wanted '$want_label'. A stale machine still holds the name: delete it in the Tailscale admin console and rename this one to '$want_label'. Exiting non-zero in ${TS_NAME_GRACE_SECONDS}s unless that is done."
fi

serve_mode=""
served_fqdn=""
serve_failed_logged=0
set_serve() {
  ts serve reset >/dev/null 2>&1 || true
  out="$(ts serve --bg --yes --https="$TS_HTTPS_PORT" "$target" 2>&1)" && ok=1 || ok=0
  what="https:$TS_HTTPS_PORT -> $target"
  if [ "$ok" = 1 ]; then
    serve_mode=https
    served_fqdn="$(self_fqdn)"
    serve_failed_logged=0
    log "serving $what as $served_fqdn"
  else
    serve_mode=""
    if [ "$serve_failed_logged" = 0 ]; then
      serve_failed_logged=1
      log "tailscale serve failed (is HTTPS enabled for the tailnet?): $out"
    fi
  fi
}

# Supervision: healthy means Running AND serve configured AND named TS_HOSTNAME. Each clock only
# starts when its condition fails, so a flap shorter than the window self-heals.
unhealthy_since=0
name_bad_since=0
last_name_log=0
last_name_ok_log=0
while :; do
  alive || die "tailscaled exited"
  now="$(date +%s)"
  if [ "$(backend_state)" = "Running" ]; then
    fqdn="$(self_fqdn)"
    # `tailscale serve` is keyed by the node's name: after a rename in the admin console the old
    # entry no longer matches ("no webserver configured for name/port"), so serve again.
    if [ "$serve_mode" = https ] && [ -n "$fqdn" ] && [ "$fqdn" != "$served_fqdn" ]; then
      log "node name changed from '$served_fqdn' to '$fqdn': re-applying serve"
      serve_mode=""
    fi
    [ "$serve_mode" = https ] || set_serve
    if [ -n "$fqdn" ] && [ "$(label_of "$fqdn")" != "$want_label" ]; then
      [ "$name_bad_since" -ne 0 ] || name_bad_since="$now"
      if [ $((now - last_name_log)) -ge 60 ]; then
        last_name_log="$now"
        log "name-check ERROR: node is named '$fqdn', wanted '$want_label.*': a stale machine holds the name. Delete it in the Tailscale admin console and rename this node."
      fi
      if [ $((now - name_bad_since)) -ge "$TS_NAME_GRACE_SECONDS" ]; then
        die "node name is '$(label_of "$fqdn")', not '$want_label', for ${TS_NAME_GRACE_SECONDS}s"
      fi
    else
      [ "$name_bad_since" -eq 0 ] || { log "name-check ok $fqdn (name is right again)"; last_name_ok_log=0; }
      name_bad_since=0
      # Heartbeat the monitor reads through Railway logs (the host cannot reach a tag:mcp-server node):
      # the newest `name-check` line must be `ok` and recent.
      if [ -n "$fqdn" ] && [ $((now - last_name_ok_log)) -ge "$TS_NAME_LOG_SECONDS" ]; then
        last_name_ok_log="$now"
        log "name-check ok $fqdn"
      fi
    fi
  else
    serve_mode=""
  fi
  if [ -n "$serve_mode" ]; then
    unhealthy_since=0
  else
    [ "$unhealthy_since" -ne 0 ] || unhealthy_since="$now"
    if [ $((now - unhealthy_since)) -ge "$TS_UNHEALTHY_SECONDS" ]; then
      die "not Running with serve configured for ${TS_UNHEALTHY_SECONDS}s"
    fi
  fi
  # `sleep` in the foreground delays TERM handling by at most one poll.
  sleep "$TS_POLL_SECONDS" &
  wait $! || true
done

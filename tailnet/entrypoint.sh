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
#   TS_EXTRA_ARGS         extra `tailscale up` flags
set -eu

log() { printf '[tailnet-sidecar] %s\n' "$*"; }
die() { log "fatal: $*"; exit 1; }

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

state="$(backend_state)"
log "backend state at start: $state"
up_args="--hostname=$TS_HOSTNAME --advertise-tags=$TS_TAGS --accept-dns=false --accept-routes=false --timeout=60s"
if [ "$state" = "NeedsLogin" ] || [ "$state" = "NoState" ]; then
  [ -n "${TS_AUTHKEY:-}" ] || die "node needs login and TS_AUTHKEY is not set"
  key="$TS_AUTHKEY"
  case "$key" in
    tskey-client-*)
      case "$key" in *preauthorized=*) ;; *) key="${key}?preauthorized=true" ;; esac
      ;;
  esac
  # shellcheck disable=SC2086
  ts up $up_args ${TS_EXTRA_ARGS:-} --auth-key="$key" ||
    die "tailscale up failed"
else
  # Already enrolled: re-apply flags without spending a key.
  # shellcheck disable=SC2086
  ts up $up_args ${TS_EXTRA_ARGS:-} ||
    die "tailscale up failed"
fi


serve_mode=""
serve_failed_logged=0
set_serve() {
  ts serve reset >/dev/null 2>&1 || true
  out="$(ts serve --bg --yes --https="$TS_HTTPS_PORT" "$target" 2>&1)" && ok=1 || ok=0
  what="https:$TS_HTTPS_PORT -> $target"
  if [ "$ok" = 1 ]; then
    serve_mode=https
    serve_failed_logged=0
    log "serving $what"
  else
    serve_mode=""
    if [ "$serve_failed_logged" = 0 ]; then
      serve_failed_logged=1
      log "tailscale serve failed (is HTTPS enabled for the tailnet?): $out"
    fi
  fi
}

# Supervision: healthy means Running AND serve configured. The clock only
# starts when it is not, so a flap shorter than the window self-heals.
unhealthy_since=0
while :; do
  alive || die "tailscaled exited"
  now="$(date +%s)"
  if [ "$(backend_state)" = "Running" ]; then
    [ "$serve_mode" = https ] || set_serve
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

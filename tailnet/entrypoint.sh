#!/bin/sh
# Tailnet sidecar for obsidian-web. Derived from mcp-kit's tailnet-sidecar/entrypoint.sh:
# joins one tailnet as a tagged node and serves https://<hostname>.<tailnet>.ts.net/ by
# proxying to UPSTREAM (normally the app's Railway private address). It supervises itself:
# any unrecoverable state exits non-zero so Railway's restart policy restarts the container.
#
# Added here: when CUSTOM_DOMAIN is set (the legacy obsidian.sherwoodcallaway.com, whose public A
# record points at this node's 100.x tailnet IP; the tailnet edge reaches the node on its ts.net
# name instead, so unset CUSTOM_DOMAIN once the old name is deleted), a
# `certs` loop (lego, DNS-01 via acme-dns) keeps a Let's Encrypt cert
# on the state volume and Caddy terminates TLS for the custom name AND the ts.net name.
# `tailscale serve` then passes raw TCP 443 to Caddy. Until Caddy is ready (first cert
# issuance takes minutes) the plain ts.net https serve stays up, so the old URL never breaks.
#   CUSTOM_DOMAIN   optional. Needs ACMEDNS_USERNAME / ACMEDNS_PASSWORD / ACMEDNS_SUBDOMAIN /
#                   ACMEDNS_FULLDOMAIN (an account from https://auth.acme-dns.io/register, whose
#                   fulldomain the zone's _acme-challenge.<CUSTOM_DOMAIN> CNAME points at).
#                   ACME_EMAIL, ACME_SERVER (e.g. the LE staging directory) optional.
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


CUSTOM_DOMAIN="${CUSTOM_DOMAIN:-}"
LEGO_PATH="$TS_STATE_DIR/lego"
caddy_pid=""
certs_pid=""

stop() {
  log "stopping"
  [ -z "$caddy_pid" ] || kill "$caddy_pid" 2>/dev/null || true
  [ -z "$certs_pid" ] || kill "$certs_pid" 2>/dev/null || true
  kill "$tailscaled_pid" 2>/dev/null || true
  wait "$tailscaled_pid" 2>/dev/null || true
}

custom_on=0
if [ -n "$CUSTOM_DOMAIN" ]; then
  if [ -z "${ACMEDNS_USERNAME:-}" ] || [ -z "${ACMEDNS_PASSWORD:-}" ] || [ -z "${ACMEDNS_SUBDOMAIN:-}" ] || [ -z "${ACMEDNS_FULLDOMAIN:-}" ]; then
    log "CUSTOM_DOMAIN set but the ACMEDNS_* account is not: custom domain off"
  else
    custom_on=1
  fi
fi

# The node's own ts.net name, for Caddy's Tailscale-issued cert.
ts_fqdn() {
  ts status --json 2>/dev/null |
    sed -n 's/^[[:space:]]*"DNSName":[[:space:]]*"\([^"]*\)".*/\1/p' | head -n 1 | sed 's/\.$//'
}

crt="$LEGO_PATH/certificates/$CUSTOM_DOMAIN.crt"

# Let's Encrypt cert for CUSTOM_DOMAIN: `lego run` the first time, then `lego renew --days 30`;
# checked every 12h. A changed cert restarts Caddy (the main loop starts it again).
certs_loop() {
  mkdir -p "$LEGO_PATH"
  # lego's acme-dns provider reads the account from this file (key = the cert's domain).
  printf '{"%s":{"username":"%s","password":"%s","fulldomain":"%s","subdomain":"%s","server_url":"https://auth.acme-dns.io"}}' \
    "$CUSTOM_DOMAIN" "$ACMEDNS_USERNAME" "$ACMEDNS_PASSWORD" "$ACMEDNS_FULLDOMAIN" "$ACMEDNS_SUBDOMAIN" \
    >"$LEGO_PATH/acme-dns.json"
  chmod 600 "$LEGO_PATH/acme-dns.json"
  export HOME="$LEGO_PATH" ACME_DNS_API_BASE=https://auth.acme-dns.io \
    ACME_DNS_STORAGE_PATH="$LEGO_PATH/acme-dns.json" LEGO_LOG_FORMAT=text
  [ -z "${ACME_SERVER:-}" ] || set -- --server "$ACME_SERVER"
  while :; do
    before="$(cksum "$crt" 2>/dev/null || true)"
    if [ -s "$crt" ]; then action="renew --days 30"; else action=run; fi
    # shellcheck disable=SC2086
    if lego --accept-tos --email "${ACME_EMAIL:-sherwood@sazabi.ai}" \
      --path "$LEGO_PATH" --domains "$CUSTOM_DOMAIN" --dns acme-dns "$@" \
      --dns.resolvers 1.1.1.1:53 --dns.resolvers 8.8.8.8:53 $action; then
      after="$(cksum "$crt" 2>/dev/null || true)"
      if [ "$before" != "$after" ]; then
        log "certificate for $CUSTOM_DOMAIN issued/renewed; restarting caddy"
        [ ! -f /tmp/caddy.pid ] || kill "$(cat /tmp/caddy.pid)" 2>/dev/null || true
      fi
      sleep 43200
    else
      log "lego failed for $CUSTOM_DOMAIN; retrying in 1h"
      sleep 3600
    fi
  done
}

start_caddy() {
  export CUSTOM_DOMAIN LEGO_PATH UPSTREAM_URL="$target"
  export TS_FQDN="${TS_FQDN:-$(ts_fqdn)}"
  XDG_CONFIG_HOME=/tmp/caddy-config XDG_DATA_HOME="$TS_STATE_DIR/caddy-data" HOME=/tmp \
    caddy run --config /etc/caddy/Caddyfile --adapter caddyfile &
  caddy_pid=$!
  echo "$caddy_pid" >/tmp/caddy.pid
  log "caddy started (pid $caddy_pid) for $CUSTOM_DOMAIN and $TS_FQDN"
}
# A killed child stays a zombie until reaped, and kill -0 still succeeds on it: read its state.
caddy_alive() {
  [ -n "$caddy_pid" ] && [ -r "/proc/$caddy_pid/status" ] && ! grep -q '^State:[[:space:]]*Z' "/proc/$caddy_pid/status"
}
# Caddy answers on its loopback TLS port (any HTTP status counts as ready).
caddy_ready() {
  code="$(curl -sk -m 3 -o /dev/null -w '%{http_code}' --resolve "$CUSTOM_DOMAIN:8443:127.0.0.1" \
    "https://$CUSTOM_DOMAIN:8443/livez" 2>/dev/null || true)"
  [ -n "$code" ] && [ "$code" != "000" ]
}

if [ "$custom_on" = 1 ]; then
  certs_loop &
  certs_pid=$!
fi

serve_mode=""
serve_failed_logged=0
caddy_bad=0
set_serve() { # https | tcp
  ts serve reset >/dev/null 2>&1 || true
  if [ "$1" = tcp ]; then
    out="$(ts serve --bg --tcp="$TS_HTTPS_PORT" tcp://127.0.0.1:8443 2>&1)" && ok=1 || ok=0
    what="tcp:$TS_HTTPS_PORT -> caddy (127.0.0.1:8443)"
  else
    out="$(ts serve --bg --yes --https="$TS_HTTPS_PORT" "$target" 2>&1)" && ok=1 || ok=0
    what="https:$TS_HTTPS_PORT -> $target"
  fi
  if [ "$ok" = 1 ]; then
    serve_mode="$1"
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
    want=https
    if [ "$custom_on" = 1 ]; then
      if [ -s "$crt" ]; then
        caddy_alive || start_caddy
        if caddy_alive && caddy_ready; then
          want=tcp; caddy_bad=0
        else
          caddy_bad=$((caddy_bad + 1))
          # Keep tcp through a short blip (cert-renewal restart); fall back after ~15s.
          if [ "$serve_mode" = tcp ] && [ "$caddy_bad" -lt 3 ]; then want=tcp; fi
        fi
      fi
    fi
    [ "$serve_mode" = "$want" ] || set_serve "$want"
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

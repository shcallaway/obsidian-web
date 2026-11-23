# Tailnet sidecar for obsidian-web: mcp-kit's tailnet-sidecar (same pinned Tailscale image,
# userspace networking, tagged node on a state volume) plus, when CUSTOM_DOMAIN is set,
# Caddy + lego so the vault also answers on a custom hostname with a real Let's Encrypt cert
# (DNS-01 through acme-dns: a one-time CNAME delegates _acme-challenge, so renewals need no
# DNS credentials and no approvals). Project-local on purpose: mcp-kit's shared
# sidecar stays unchanged for every other server.
# No VOLUME instruction: Railway rejects it; mount the `tailnet-state` volume at /var/lib/tailscale.
FROM tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4

RUN apk add --no-cache ca-certificates curl
COPY --from=caddy:2.11.7 /usr/bin/caddy /usr/local/bin/caddy
RUN set -eu; cd /tmp; \
    curl -fsSL -o lego.tar.gz https://github.com/go-acme/lego/releases/download/v5.5.2/lego_v5.5.2_linux_amd64.tar.gz; \
    echo "2a35505089e7772c92e1e9ac144df91151ef2eca8568630db0ff91fca06d9bef  lego.tar.gz" | sha256sum -c -; \
    tar -xzf lego.tar.gz -C /usr/local/bin lego; rm lego.tar.gz; lego --version

COPY Caddyfile /etc/caddy/Caddyfile
COPY entrypoint.sh /usr/local/bin/tailnet-sidecar
RUN chmod 0755 /usr/local/bin/tailnet-sidecar

ENV TS_STATE_DIR=/var/lib/tailscale
ENTRYPOINT ["/usr/local/bin/tailnet-sidecar"]

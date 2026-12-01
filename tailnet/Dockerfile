# Tailnet sidecar for obsidian-web: mcp-kit's tailnet-sidecar (same pinned Tailscale image,
# userspace networking, tagged node on a state volume) serving the node's ts.net name.
# Project-local on purpose: mcp-kit's shared sidecar stays unchanged for every other server.
# No VOLUME instruction: Railway rejects it; mount the `tailnet-state` volume at /var/lib/tailscale.
FROM tailscale/tailscale:v1.104.7@sha256:72c1e19e0aedca96b8533bbb0b4368564410ff20b17e53b804eb6c1f04a31be4

RUN apk add --no-cache ca-certificates

COPY entrypoint.sh /usr/local/bin/tailnet-sidecar
RUN chmod 0755 /usr/local/bin/tailnet-sidecar

ENV TS_STATE_DIR=/var/lib/tailscale
ENTRYPOINT ["/usr/local/bin/tailnet-sidecar"]

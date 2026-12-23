# obsidian-web: read-only web viewer for the personal Obsidian vault ("Main"), served only on
# the tailnet by the sibling `tailnet` service (mcp-kit tailnet-sidecar). Obsidian Headless
# Sync mirrors the vault into /data/vault (download only); the Node app in app/ reads it
# directly and serves on :8080. No build step. s6-overlay supervises setup, sync and the app.
# No VOLUME instruction: Railway rejects it, the `web-data` volume mounts at /data.

# ---- build stage: full image has the toolchain better-sqlite3 needs if no prebuilt binary matches
FROM --platform=linux/amd64 node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63 AS build

# obsidian-headless, the app's libraries and the two font packages, pinned by package.json + lockfile.
WORKDIR /opt/obsidian-web
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --omit=dev && npm cache clean --force

# ---- runtime
FROM --platform=linux/amd64 node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

ARG S6_OVERLAY_VERSION=3.2.1.0
ARG S6_NOARCH_SHA256=42e038a9a00fc0fef70bf0bc42f625a9c14f8ecdfe77d4ad93281edf717e10c5
ARG S6_X86_64_SHA256=8bcbc2cada58426f976b159dcc4e06cbb1454d5f39252b3bb0c778ccf71c9435

RUN apt-get update && \
  apt-get install --yes --no-install-recommends ca-certificates curl xz-utils procps rsync util-linux && \
  rm -rf /var/lib/apt/lists/* && \
  cd /tmp && \
  curl -fsSLO "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" && \
  curl -fsSLO "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-x86_64.tar.xz" && \
  echo "${S6_NOARCH_SHA256}  s6-overlay-noarch.tar.xz" | sha256sum -c - && \
  echo "${S6_X86_64_SHA256}  s6-overlay-x86_64.tar.xz" | sha256sum -c - && \
  tar -C / -Jxpf s6-overlay-noarch.tar.xz && \
  tar -C / -Jxpf s6-overlay-x86_64.tar.xz && \
  rm -f s6-overlay-*.tar.xz

COPY --from=build --chown=node:node /opt/obsidian-web/node_modules /opt/obsidian-web/node_modules
RUN ln -s /opt/obsidian-web/node_modules/.bin/ob /usr/local/bin/ob

COPY --chown=node:node package.json /opt/obsidian-web/package.json
COPY --chown=node:node scripts /opt/obsidian-web/scripts
COPY --chown=node:node server /opt/obsidian-web/server
COPY --chown=node:node app /opt/obsidian-web/app
COPY --chown=node:node fixtures/demo-vault /opt/obsidian-web/fixtures/demo-vault
COPY s6/cont-init.d /etc/cont-init.d
COPY s6/services.d /etc/services.d

ENV S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
  S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
  XDG_CONFIG_HOME=/data/config \
  APP_PORT=8080 \
  TS_TAILNET_SUFFIX=siamese-chromatic.ts.net \
  TZ=America/Los_Angeles

EXPOSE 8080
ENTRYPOINT ["/init"]

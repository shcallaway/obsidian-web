# obsidian-web: read-only web viewer for the personal Obsidian vault ("Main"), served only on
# the tailnet by the sibling `tailnet` service (mcp-kit tailnet-sidecar). Obsidian Headless
# Sync mirrors the vault into /data/vault (download only); a build loop renders it with
# Quartz and serves the last good build with nginx on :8080. s6-overlay supervises all of it.
# No VOLUME instruction: Railway rejects it, the `web-data` volume mounts at /data.

# ---- build stage: full image has the toolchain better-sqlite3 needs if no prebuilt binary matches
FROM --platform=linux/amd64 node:22-bookworm AS build

# Quartz v5.1.0, with a small, in-repo patch set on the upstream commit.
ARG QUARTZ_SHA=2ec28ddd04984d4827b5e1718a9d85f20eced38a

RUN git init -q /opt/quartz && \
  cd /opt/quartz && \
  git remote add origin https://github.com/jackyzha0/quartz.git && \
  git fetch -q --depth 1 origin "$QUARTZ_SHA" && \
  git checkout -q FETCH_HEAD && \
  rm -rf .git && \
  npm ci --no-audit --no-fund && \
  npm cache clean --force

# Apply to the locked plugin distributions as well as Quartz itself. Fail the image
# build on drift rather than silently running stock or a partially patched tree.
COPY patches/*.patch /tmp/quartz-patches/
# Preserve only the stock originals of patched files for the opt-in parity check.
# New/deleted/renamed paths require updating how the stock tree is reconstructed.
RUN cd /opt/quartz && \
  git apply --numstat /tmp/quartz-patches/*.patch > /tmp/patch-paths && \
  mkdir /opt/quartz-stock-originals && \
  while read -r added removed path; do \
    test "$added" != - && test "$removed" != - && test -f "$path" && \
    cp --parents "$path" /opt/quartz-stock-originals/ || exit 1; \
  done < /tmp/patch-paths && \
  git apply /tmp/quartz-patches/*.patch && \
  while read -r added removed path; do test -f "$path" || exit 1; done < /tmp/patch-paths

# obsidian-headless, pagefind and the two font packages, pinned by package.json + lockfile.
WORKDIR /opt/obsidian-web
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --omit=dev && npm cache clean --force

# ---- runtime
FROM --platform=linux/amd64 node:22-bookworm-slim

ARG S6_OVERLAY_VERSION=3.2.1.0
ARG S6_NOARCH_SHA256=42e038a9a00fc0fef70bf0bc42f625a9c14f8ecdfe77d4ad93281edf717e10c5
ARG S6_X86_64_SHA256=8bcbc2cada58426f976b159dcc4e06cbb1454d5f39252b3bb0c778ccf71c9435

RUN apt-get update && \
  apt-get install --yes --no-install-recommends ca-certificates curl xz-utils nginx-light procps rsync util-linux && \
  rm -rf /var/lib/apt/lists/* && \
  cd /tmp && \
  curl -fsSLO "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" && \
  curl -fsSLO "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-x86_64.tar.xz" && \
  echo "${S6_NOARCH_SHA256}  s6-overlay-noarch.tar.xz" | sha256sum -c - && \
  echo "${S6_X86_64_SHA256}  s6-overlay-x86_64.tar.xz" | sha256sum -c - && \
  tar -C / -Jxpf s6-overlay-noarch.tar.xz && \
  tar -C / -Jxpf s6-overlay-x86_64.tar.xz && \
  rm -f s6-overlay-*.tar.xz

COPY --from=build --chown=node:node /opt/quartz /opt/quartz
COPY --from=build /opt/quartz-stock-originals /opt/quartz-stock-originals
COPY --from=build --chown=node:node /opt/obsidian-web/node_modules /opt/obsidian-web/node_modules
RUN ln -s /opt/obsidian-web/node_modules/.bin/ob /usr/local/bin/ob

# Our layer on top of Quartz: config, theme, head, the Pagefind search plugin, and the fonts
# (Inter Variable and JetBrains Mono from the gui design system's own font packages).
COPY --chown=node:node quartz.config.yaml /opt/quartz/quartz.config.yaml
COPY --chown=node:node custom.scss /opt/quartz/quartz/styles/custom.scss
COPY --chown=node:node quartz-overrides/Head.tsx /opt/quartz/quartz/components/Head.tsx
COPY --chown=node:node quartz-plugins /opt/quartz/quartz-plugins
RUN mkdir -p /opt/quartz/quartz/static/fonts && \
  cp /opt/obsidian-web/node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2 \
     /opt/obsidian-web/node_modules/@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2 \
     /opt/obsidian-web/node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2 \
     /opt/obsidian-web/node_modules/@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2 \
     /opt/quartz/quartz/static/fonts/ && \
  chown -R node:node /opt/quartz/quartz/static/fonts

COPY --chown=node:node package.json /opt/obsidian-web/package.json
COPY --chown=node:node scripts /opt/obsidian-web/scripts
COPY --chown=node:node server /opt/obsidian-web/server
COPY --chown=node:node app /opt/obsidian-web/app
COPY --chown=node:node fixtures/demo-vault /opt/obsidian-web/fixtures/demo-vault
COPY quartz.config.yaml custom.scss /opt/obsidian-web/
COPY quartz-overrides /opt/obsidian-web/quartz-overrides
COPY web /opt/obsidian-web/web
COPY nginx.conf /etc/nginx/nginx.conf
COPY obsidian-web-headers.conf /etc/nginx/obsidian-web-headers.conf
COPY s6/cont-init.d /etc/cont-init.d
COPY s6/services.d /etc/services.d

# The site's host is `SITE_HOST`, default `obsidian.${TS_TAILNET_SUFFIX}` (derived at runtime in
# scripts/build-loop.mjs). TS_TAILNET_SUFFIX is the one place the tailnet name lives: the tailnet
# rename is a one-line env flip on this service. Set SITE_HOST only to override the whole host.
ENV S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
  S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
  XDG_CONFIG_HOME=/data/config \
  APP_PORT=8082 \
  TS_TAILNET_SUFFIX=siamese-chromatic.ts.net \
  QUARTZ_TRACK_NOTE_DEPENDENCIES=1 \
  TZ=America/Los_Angeles

EXPOSE 8080
ENTRYPOINT ["/init"]

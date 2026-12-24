# Vault viewer: a read-only web viewer for an Obsidian vault. Serves a local folder as it is, or mirrors
# an Obsidian Sync vault (`ob sync`, download only) and serves that. One image, both modes; the mode is the
# VAULT_SOURCE variable (folder by default). s6-overlay supervises the viewer and, in sync mode, the
# one-time sign-in page and the sync loop. Credentials come from the environment at run time and are
# never baked into the image. Build for amd64 and arm64.
# No VOLUME instruction (some hosts reject it): mount a volume at /data for state.

# ---- build stage: the app's libraries, pinned by package.json and the lockfile
FROM node:22-bookworm@sha256:9e8b1147e80ab337b0f2f41bfac690fea276ca07260da6131096cee403152d63 AS build
WORKDIR /opt/vault-viewer
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --omit=dev && npm cache clean --force

# ---- runtime
FROM node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e

ARG TARGETARCH
ARG S6_OVERLAY_VERSION=3.2.1.0
ARG S6_NOARCH_SHA256=42e038a9a00fc0fef70bf0bc42f625a9c14f8ecdfe77d4ad93281edf717e10c5
ARG S6_X86_64_SHA256=8bcbc2cada58426f976b159dcc4e06cbb1454d5f39252b3bb0c778ccf71c9435
ARG S6_AARCH64_SHA256=c8fd6b1f0380d399422fc986a1e6799f6a287e2cfa24813ad0b6a4fb4fa755cc

RUN apt-get update && \
  apt-get install --yes --no-install-recommends ca-certificates curl xz-utils procps rsync util-linux && \
  rm -rf /var/lib/apt/lists/* && \
  case "${TARGETARCH:-amd64}" in \
    amd64) S6_ARCH=x86_64; S6_ARCH_SHA256="${S6_X86_64_SHA256}" ;; \
    arm64) S6_ARCH=aarch64; S6_ARCH_SHA256="${S6_AARCH64_SHA256}" ;; \
    *) echo "unsupported architecture: ${TARGETARCH}" >&2; exit 1 ;; \
  esac && \
  cd /tmp && \
  curl -fsSLO "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-noarch.tar.xz" && \
  curl -fsSLO "https://github.com/just-containers/s6-overlay/releases/download/v${S6_OVERLAY_VERSION}/s6-overlay-${S6_ARCH}.tar.xz" && \
  echo "${S6_NOARCH_SHA256}  s6-overlay-noarch.tar.xz" | sha256sum -c - && \
  echo "${S6_ARCH_SHA256}  s6-overlay-${S6_ARCH}.tar.xz" | sha256sum -c - && \
  tar -C / -Jxpf s6-overlay-noarch.tar.xz && \
  tar -C / -Jxpf "s6-overlay-${S6_ARCH}.tar.xz" && \
  rm -f s6-overlay-*.tar.xz

COPY --from=build --chown=node:node /opt/vault-viewer/node_modules /opt/vault-viewer/node_modules
RUN ln -s /opt/vault-viewer/node_modules/.bin/ob /usr/local/bin/ob

COPY --chown=node:node package.json /opt/vault-viewer/package.json
COPY --chown=node:node scripts /opt/vault-viewer/scripts
COPY --chown=node:node server /opt/vault-viewer/server
COPY --chown=node:node app /opt/vault-viewer/app
COPY --chown=node:node fixtures/demo-vault /opt/vault-viewer/fixtures/demo-vault
COPY s6/cont-init.d /etc/cont-init.d
COPY s6/services.d /etc/services.d

ENV S6_BEHAVIOUR_IF_STAGE2_FAILS=2 \
  S6_CMD_WAIT_FOR_SERVICES_MAXTIME=0 \
  XDG_CONFIG_HOME=/data/config \
  APP_PORT=8080 \
  VAULT_SOURCE=folder \
  VAULT_DIR=/data/vault \
  TZ=UTC

EXPOSE 8080
ENTRYPOINT ["/init"]

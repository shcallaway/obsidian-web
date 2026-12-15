# obsidian-web

Read-only web viewer for my personal Obsidian vault ("Main"), reachable only on my tailnet at
`https://obsidian.${TS_TAILNET_SUFFIX}` (today `obsidian.siamese-chromatic.ts.net`), served by the `obsidian` tailnet sidecar node itself with its own ts.net certificate. The old `obsidian.internal.sherwoodcallaway.com` name was the tailnet edge's and goes away with the edge (exposure migration v3); the old public `obsidian` + `.sherwoodcallaway.com` name and the sidecar's custom-domain cert path were removed 2026-12-01. Private repo; design: Obsidian note `PRDs/Personal Vault Web Viewer`,
ops reference: skill `self-hosted-mcp-servers` → `references/obsidian-web.md`.

```
Obsidian Sync (E2EE) -- ob sync --continuous (mirror-remote, download only) --> /data/vault
  build loop (checks the synced tree every 10 seconds): staged changes -> stock Quartz watch
  -> validate the changed pages and content index -> atomic `/data/site/current` swap.
  Pagefind and link diagnostics follow in one low-priority background job. The previous index
  remains available while the new one is generated; `/status.json` identifies both generations.
  nginx :8080  ->  tailnet sidecar (separate Railway service, node `obsidian`)  ->  https://obsidian.${TS_TAILNET_SUFFIX}
```

- `Dockerfile`: Node 22, `obsidian-headless` and Pagefind pinned by `package-lock.json`, Quartz pinned to an upstream
  commit and overlaid with `quartz.config.yaml`, `custom.scss` (gui tokens), `quartz-overrides/` and
  `quartz-plugins/`. s6-overlay supervises `sync`, `build-loop`, `nginx` and `setup`.
- Host config (env on the web service): `TS_TAILNET_SUFFIX` (no leading dot; the Dockerfile defaults it, and the tailnet
  rename is a one-line flip of it) and optional `SITE_HOST` (default `obsidian.${TS_TAILNET_SUFFIX}`). `quartz.config.yaml`
  holds a `__SITE_HOST__` placeholder; the build loop renders it into `/opt/quartz` before starting Quartz, and a host change
  triggers a rebuild. The MCP node (`obsidian-mcp`) is a different service and unaffected.
- `scripts/build-loop.mjs`: the loop and `/data/status/status.json`. `scripts/sync-run.sh`: the sync wrapper.
- `server/setup.mjs`: one-time Obsidian sign-in page at `/setup` (it removes itself once linked).
- `/status.json` (sync and build freshness, note and broken-link counts), `/broken-links.json`, `/health`, `/livez`.
- Ignored and never synced: `.obsidian/`, `.trash/`, `About Me/`, `Scratch/`.

Every change a sync makes (new notes, edits, frontmatter, deletes, attachments) goes to one
long-lived stock Quartz watcher, one batch at a time; the loop publishes once a rebuild that
began after the batch has finished and the changed pages are fresh. Quartz v5 re-renders every
folder and tag page on each watch rebuild, so a batch takes about a minute on the real vault
(~2k listing pages), not the ~8 minute clean build. Clean builds happen only at startup, after a
watcher failure, on an overlay change, when the watcher never picks up or never finishes a batch
(60 s / 10 min), and in the nightly reconciliation (`RECONCILE_HOUR_UTC`, default 11 = 3-4 am
Pacific) that clears what watch mode leaves behind: redirects for removed aliases, pages for
tags or folders that no longer exist, embeds on unchanged pages. Service logs carry
`changes_staged`, `published` (`mode`, `seconds` from batch to publish), `full_build` with its
reason, and the watcher's own `Done rebuilding` lines.
The 404 keeps its HTTP status, shows live build status and retries the original URL for three minutes.

No unit tests (house rule): verify with a build, `node --check` and the live checks in the ops reference.

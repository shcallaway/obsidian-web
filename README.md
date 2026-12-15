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

Ordinary new notes and body edits take the incremental path. Initial startup, removals,
attachment changes, frontmatter changes and a failed incremental validation get a clean
build instead; the last good site stays up. A daily clean reconciliation after incremental
builds refreshes dependencies Quartz watch does not re-render (for example, embeds on
unchanged pages). Warm timing is not a guarantee during a clean rebuild or slow vault sync.
The 404 keeps its HTTP status, shows live build status and retries the original URL for three minutes.

No unit tests (house rule): verify with a build, `node --check` and the live checks in the ops reference.

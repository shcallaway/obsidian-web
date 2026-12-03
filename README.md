# obsidian-web

Read-only web viewer for my personal Obsidian vault ("Main"), reachable only on my tailnet at
`https://obsidian.${TS_TAILNET_SUFFIX}` (today `obsidian.siamese-chromatic.ts.net`), served by the `obsidian` tailnet sidecar node itself with its own ts.net certificate. The old `obsidian.internal.sherwoodcallaway.com` name was the tailnet edge's and goes away with the edge (exposure migration v3); the old public `obsidian` + `.sherwoodcallaway.com` name and the sidecar's custom-domain cert path were removed 2026-12-01. Private repo; design: Obsidian note `PRDs/Personal Vault Web Viewer`,
ops reference: skill `self-hosted-mcp-servers` → `references/obsidian-web.md`.

```
Obsidian Sync (E2EE) -- ob sync --continuous (mirror-remote, download only) --> /data/vault
  build loop (every 5 min, hash-gated): rsync stage -> Quartz -> Pagefind -> link check
  -> atomic symlink swap /data/site/current (last good build keeps serving on failure)
  nginx :8080  ->  tailnet sidecar (separate Railway service, node `obsidian`)  ->  https://obsidian.${TS_TAILNET_SUFFIX}
```

- `Dockerfile`: Node 22, `obsidian-headless` and Pagefind pinned by `package-lock.json`, Quartz pinned to an upstream
  commit and overlaid with `quartz.config.yaml`, `custom.scss` (gui tokens), `quartz-overrides/` and
  `quartz-plugins/`. s6-overlay supervises `sync`, `build-loop`, `nginx` and `setup`.
- Host config (env on the web service): `TS_TAILNET_SUFFIX` (no leading dot; the Dockerfile defaults it, and the tailnet
  rename is a one-line flip of it) and optional `SITE_HOST` (default `obsidian.${TS_TAILNET_SUFFIX}`). `quartz.config.yaml`
  holds a `__SITE_HOST__` placeholder; the build loop renders it into `/opt/quartz` before every build, and a host change
  triggers a rebuild. The MCP node (`obsidian-mcp`) is a different service and unaffected.
- `scripts/build-loop.mjs`: the loop and `/data/status/status.json`. `scripts/sync-run.sh`: the sync wrapper.
- `server/setup.mjs`: one-time Obsidian sign-in page at `/setup` (it removes itself once linked).
- `/status.json` (sync and build freshness, note and broken-link counts), `/broken-links.json`, `/health`, `/livez`.
- Ignored and never synced: `.obsidian/`, `.trash/`, `About Me/`, `Scratch/`.

No unit tests (house rule): verify with a build, `node --check` and the live checks in the ops reference.

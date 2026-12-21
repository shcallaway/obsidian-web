# obsidian-web

Read-only web viewer for my personal Obsidian vault ("Main"), reachable only on my tailnet at
`https://obsidian.${TS_TAILNET_SUFFIX}` (today `obsidian.siamese-chromatic.ts.net`), served by the `obsidian` tailnet
sidecar node itself with its own ts.net certificate. Spec: Obsidian `PRDs/Vault Viewer App`. Ops reference: skill
`self-hosted-mcp-servers` → `references/obsidian-web.md`.

```
Obsidian Sync (E2EE) -- ob sync --continuous (mirror-remote, download only) --> /data/vault
  app/server.ts (Node, no build step) reads the vault directly, keeps an in-memory index
  (links, backlinks, tags, folders, aliases) and re-indexes a note ~1 s after its file changes
  :8080  ->  tailnet sidecar (separate Railway service, node `obsidian`)  ->  https://obsidian.${TS_TAILNET_SUFFIX}
```

- `app/`: the viewer (Hono). `vault.ts` index and watcher, `markdown.ts` Obsidian-flavoured rendering (callouts, embeds,
  wikilinks, aliases, math, mermaid), `pages.ts` page shells, `cortex.ts` passage search through vault-cortex,
  `static/` the ⌘K palette, live-update client and theme toggle, `styles/` the `@shcallaway/gui` tokens
  (`npm run sync-gui` refreshes `styles/gui.css` from gui main) plus the reading prose variant.
- `Dockerfile`: Node 22, `obsidian-headless` and the app's libraries pinned by `package-lock.json`. s6-overlay supervises
  `setup`, `sync` and `vault-app`.
- Env on the `web` service: `TS_TAILNET_SUFFIX` (the Dockerfile defaults it), `VAULT_CORTEX_URL` and `VAULT_CORTEX_TOKEN`
  (a Railway reference to vault-cortex's access token; passage search, optional: without them search is titles only).
- `scripts/sync-run.sh`: the sync wrapper. `server/setup.mjs`: one-time Obsidian sign-in page at `/setup` (it removes
  itself once linked). `scripts/smoke.mjs`: synthetic-vault feature, live-edit and delete check (`npm run build`).
- Endpoints: `/status.json` (sync and index freshness, note and unresolved-link counts), `/broken-links.json`,
  `/health`, `/livez`.
- The viewer shows every note and attachment in the vault. Only Obsidian's own `.obsidian/` and `.trash/` are left out, and
  no folder is excluded from sync (`SYNC_EXCLUDED_FOLDERS` stays empty; all attachment types are synced).
- Logs are one JSON line per event (`index_ready`, `vault_change`, `search_passages`, `stats`, `slow_request`), counts and
  timings only, never note paths or text. Railway shows them under `attributes`, not `message`.

No unit tests (house rule): verify with `npm run typecheck`, `npm run lint`, `npm run build` (synthetic fixtures in
`fixtures/demo-vault`, made up) and the live checks in the ops reference. Vault contents never go in this repo.

The previous Quartz-based build (patch set, build loop, Pagefind, nginx) was removed when the viewer took over; see git
history before the switch-over PR to restore it.

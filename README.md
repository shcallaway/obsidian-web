# obsidian-web

Read-only web viewer for my personal Obsidian vault ("Main"), reachable only on my tailnet at
`https://obsidian.${TS_TAILNET_SUFFIX}` (today `obsidian.siamese-chromatic.ts.net`), served by the `obsidian` tailnet sidecar node itself with its own ts.net certificate. The old `obsidian.internal.sherwoodcallaway.com` name was the tailnet edge's and goes away with the edge (exposure migration v3); the old public `obsidian` + `.sherwoodcallaway.com` name and the sidecar's custom-domain cert path were removed 2026-12-01. Private repo; design: Obsidian note `PRDs/Personal Vault Web Viewer`,
ops reference: skill `self-hosted-mcp-servers` → `references/obsidian-web.md`.

```
Obsidian Sync (E2EE) -- ob sync --continuous (mirror-remote, download only) --> /data/vault
  build loop (filesystem wake + 10-second safety scan): staged changes -> patched Quartz worker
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

The build loop hands each complete batch, including changes to the generated home,
to one long-lived Quartz worker. Quartz acknowledges that exact batch before the
build loop validates or snapshots it. It does not independently poll the staged tree.
For incremental publishes the build loop hardlinks the previous immutable snapshot
and applies only that batch’s reported output writes and removals. It never links
from Quartz’s mutable output. Emitters must yield every written path and report any
unlinks via the batch journal; a failed snapshot leaves the previous site serving.
The pinned
patch set in [`patches/`](patches/) indexes tag/folder membership, skips unchanged listing
and redirect outputs, and refreshes notes affected by link, embed, or breadcrumb changes.
The content index is still rebuilt for graph, explorer, and search consumers. Pagefind
and link diagnostics still run after publish. A clean render runs at startup, on watcher
failure or timeout, on overlay changes, and nightly (`RECONCILE_HOUR_UTC`, default 11).
The previous site remains available until the changed pages and index are ready. Inspect
`changes_staged`, `quartz_profile`, and `published` (`mode`, `seconds`) to separate
Quartz time from staging and publish time.
The 404 keeps its HTTP status, shows live build status and retries the original URL for three minutes.

No unit tests (house rule): verify with a build, `node --check` and the live checks in the ops reference.


### Maintaining the Quartz patches

The Docker build applies the ordered patches after `npm ci` (the community package
distributions are also pinned in upstream's lockfile). Do not apply them with fuzz or
skip failed hunks. On an upgrade, make a clean checkout at the proposed Quartz SHA,
install its lockfile, port the hunks, and repeat the output comparison below before
changing `QUARTZ_SHA`. `QUARTZ_TRACK_NOTE_DEPENDENCIES=1` is specific to the layout in
this repo, including exactly one Explorer instance. Audit the dependency keys before
adding a server-rendered layout component that reads other notes. Disabling the flag
rerenders notes and listings but still reconciles output bytes and prunes stale files.

### Verify on a private vault snapshot

Keep the snapshot on an authorized machine. Do not upload it, the build outputs, or
path-bearing diffs to CI or GitHub. In two local Quartz checkouts at the Dockerfile's
pinned SHA, run `npm ci` and apply the same Dockerfile overlays to both (including
rendering `__SITE_HOST__` to the same hostname). In the patched checkout only, run
`git apply /absolute/path/to/obsidian-web/patches/*.patch`. Use the same content path
and Node 22.15 or later in the 22.x line for both builds. The verifier at
`scripts/verify-quartz-publish.mjs` takes a disposable snapshot copy and the two
prepared checkouts. It compares a stock full build to patched watch startup, then
compares incremental snapshots against fresh patched builds after creation, body edit,
title/tag/alias edit, and deletion, with a companion attachment changed in each batch.
It also checks that overlaying a batch never mutates the previous snapshot. It prints aggregate counts and fixed output
categories without exposing paths. A verifier-only loader gives the pinned date
plugin one shared fallback instant (e.g. for malformed frontmatter dates).
File mtimes, explicit dates and the watcher's real clock are unchanged. If startup differs,
an additional patched full build distinguishes startup from full-emit differences.
The verifier still runs all four watch scenarios on a byte mismatch and exits
nonzero at the end. The cold comparison normalizes only the generated Explorer and table-of-contents IDs; patched incrementals must be byte-identical to the fresh patched builds.
Run with `--help` for arguments. Check live separately from an authorized tailnet client: require HTML
sentinel plus the exact index key on create/edit, then 404 plus no index key on delete.

### Verify inside Railway `web` (operator only)

Set the `web` service variable `QUARTZ_PARITY_RUN` to a unique label (1–64 ASCII
letters, digits, underscores or hyphens) for one normal `web` deployment. With it
unset or empty, no check runs. The verifier waits until the viewer is serving, then
copies a stable staged snapshot with mtimes intact. The staged input and published
site are never modified. The run has low CPU and disk priority, uses private
container-local scratch space, and drops service credentials before rendering.

In Railway logs, filter by the run label and inspect `quartz_parity_result` events
for the stock/patched and four watch/fresh counts. Require zero differences and
`quartz_parity_passed`, which is emitted only after cleanup. A `quartz_parity_failed`
event reports the failed phase but no note details. The ID is claimed once on the
`web` volume; use a new label for a deliberate retry. Clear the variable without
triggering a deploy after collecting the result. This does not exercise tailnet
access or measure wall-clock publish latency.

### Draft for upstream (do not open without Sherwood's approval)

**Title:** Reconcile Quartz watch page outputs and refresh links when addresses change

**Problem:** Each watch rebuild regenerates virtual page listings and rewrites their
HTML regardless of whether the listing changed. Removed virtual pages can persist until
a full rebuild. Existing notes' shortest-path links can also retain stale resolutions
when targets appear or disappear.

**Proposal:** Track dispatcher-owned output paths and HTML digests per watch context;
rebuild virtual metadata for the content index, write only new/changed outputs, prune
removed paths, and reparse sources when their recorded link dependencies can resolve
differently. Cold builds stay authoritative. The `02` and `04` patches form the Quartz
core diff; apply them to a local branch at the pinned SHA. The obsidian-web-specific
layout skip is opt-in; omit that policy, or formalize render dependencies through an
upstream API, before submitting. The `01`, `03`, `05`, `06`, and `07` package patches target
separate community plugins; port the JS hunks to their TypeScript sources independently.

**Validation:** Compare cold and incremental outputs on the same snapshot after new,
edit, metadata changes, and delete; report only counts/timings or a synthetic repro.

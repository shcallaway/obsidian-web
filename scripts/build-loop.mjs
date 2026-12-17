// Publish a validated Quartz snapshot, then refresh search and link diagnostics separately.
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  appendFileSync, copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync,
  statSync, symlinkSync, watch, writeFileSync, utimesSync,
} from "node:fs"
import { dirname, join, relative, sep } from "node:path"

import { startQuartz } from "./quartz-watch.mjs"
import { readContentIndex, writeSlimContentIndex } from "./slim-content-index.mjs"
import { applySnapshotDelta, cloneSnapshot } from "./snapshot-delta.mjs"

const env = (k, d) => process.env[k] ?? d
const DATA = env("DATA_DIR", "/data")
const VAULT = env("VAULT_DIR", `${DATA}/vault`)
const SITE = env("SITE_DIR", `${DATA}/site`)
const WORK = env("WORK_DIR", `${DATA}/work`)
const STATUS_DIR = env("STATUS_DIR", `${DATA}/status`)
const STATE = env("STATE_DIR", `${DATA}/state`)
const QUARTZ = env("QUARTZ_DIR", "/opt/quartz")
const APP = env("APP_DIR", "/opt/obsidian-web")
// The public host derives from the tailnet suffix (no leading dot, e.g. "<tailnet>.ts.net"), so a
// tailnet rename is an env flip. The Dockerfile defaults TS_TAILNET_SUFFIX; SITE_HOST overrides all.
const TS_TAILNET_SUFFIX = env("TS_TAILNET_SUFFIX", "").replace(/^\./, "")
const SITE_HOST = env("SITE_HOST", TS_TAILNET_SUFFIX ? `obsidian.${TS_TAILNET_SUFFIX}` : "")
if (!SITE_HOST) {
  console.error("fatal: set SITE_HOST or TS_TAILNET_SUFFIX (the Dockerfile defaults the latter)")
  process.exit(1)
}
const INTERVAL = Number(env("BUILD_INTERVAL_SECONDS", "10")) * 1000
const BUILD_TIMEOUT = Number(env("BUILD_TIMEOUT_SECONDS", "900")) * 1000
const CONCURRENCY = env("QUARTZ_CONCURRENCY", "2")
const PROFILE_QUARTZ = env("QUARTZ_PROFILE", "1") === "1"
const RETRY_INTERVAL = 60_000
// A batch that is never acknowledged falls back to a clean build.
const INCREMENTAL_TIMEOUT = Number(env("INCREMENTAL_TIMEOUT_SECONDS", "600")) * 1000
// Clean reconciliation runs in this UTC hour (11 = 3-4 am Pacific) when incremental publishes happened.
const RECONCILE_HOUR_UTC = Number(env("RECONCILE_HOUR_UTC", "11"))
const KEEP_BUILDS = 2
// Folders that never render (also excluded from sync): keep in step with quartz.config.yaml.
const IGNORED = new Set([".obsidian", ".trash", ".git", "About Me", "Scratch"])
const PAGEFIND = env("PAGEFIND_BIN", `${APP}/node_modules/.bin/pagefind`)

const nowIso = () => new Date().toISOString()
const log = (level, event, extra = {}) =>
  console.log(JSON.stringify({ time: nowIso(), level, service: "obsidian-web", event, ...extra }))

for (const d of [SITE, WORK, STATUS_DIR, STATE]) mkdirSync(d, { recursive: true })

const status = {
  state: "starting",
  siteHost: SITE_HOST,
  lastCheckedAt: null,
  lastSyncAt: null,
  build: null,
  enrichment: null,
  links: null,
  lastError: null,
}

function readLastSync() {
  try {
    const s = Number(readFileSync(join(STATE, "last-sync"), "utf8").trim())
    return Number.isFinite(s) && s > 0 ? new Date(s * 1000).toISOString() : null
  } catch {
    // catch-default: no sync heartbeat yet (not signed in, or the first sync is running).
    return null
  }
}

function writeStatus() {
  status.lastSyncAt = readLastSync()
  status.now = nowIso()
  const tmp = join(STATUS_DIR, "status.json.tmp")
  writeFileSync(tmp, JSON.stringify(status, null, 2) + "\n")
  renameSync(tmp, join(STATUS_DIR, "status.json"))
}

function run(cmd, args, opts = {}) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"], ...opts })
    let out = ""
    const keep = (b) => {
      out += b.toString()
      if (out.length > 200_000) out = out.slice(-100_000)
    }
    child.stdout.on("data", keep)
    child.stderr.on("data", keep)
    const timer = opts.timeout
      ? setTimeout(() => {
          child.kill("SIGTERM")
          setTimeout(() => child.kill("SIGKILL"), 10_000)
        }, opts.timeout)
      : null
    child.on("close", (code) => {
      if (timer) clearTimeout(timer)
      resolve({ code, out })
    })
    child.on("error", (e) => resolve({ code: -1, out: String(e) }))
  })
}

// ---- vault hash: relative path, size and mtime of every rendered file ----
function* walk(dir, base = dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED.has(entry.name) && dir === base) continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full, base)
    else if (entry.isFile()) yield full
  }
}

function vaultFingerprint() {
  const h = createHash("sha256")
  let notes = 0
  const entries = []
  for (const f of walk(VAULT)) {
    const st = statSync(f)
    entries.push([relative(VAULT, f).split(sep).join("/"), st.size, st.mtimeMs, st.ctimeMs])
    if (f.endsWith(".md")) notes++
  }
  entries.sort((a, b) => (a[0] < b[0] ? -1 : 1))
  for (const e of entries) h.update(e.join("\u0000") + "\n")
  return { hash: h.digest("hex"), notes, files: entries.length, entries }
}

// The overlay itself is part of the input: a new image rebuilds the site.
function overlayRevision() {
  const h = createHash("sha256")
  for (const f of ["quartz.config.yaml", "custom.scss", "quartz-overrides/Head.tsx"]) {
    try {
      h.update(readFileSync(join(APP, f)))
    } catch {
      // catch-default: a missing overlay file just changes the revision.
    }
  }
  for (const script of ["build-loop.mjs", "quartz-watch.mjs", "slim-content-index.mjs", "snapshot-delta.mjs"]) {
    h.update(readFileSync(new URL(script, import.meta.url)))
  }
  h.update(SITE_HOST) // a host change (tailnet rename) rebuilds the site with the new baseUrl
  return h.digest("hex").slice(0, 12)
}

// quartz.config.yaml is a template: bake SITE_HOST into the copy Quartz reads.
function renderQuartzConfig() {
  const tpl = readFileSync(join(APP, "quartz.config.yaml"), "utf8")
  if (!tpl.includes("__SITE_HOST__")) throw new Error("quartz.config.yaml lost its __SITE_HOST__ placeholder")
  writeFileSync(join(QUARTZ, "quartz.config.yaml"), tpl.replaceAll("__SITE_HOST__", SITE_HOST))
}

// ---- home page: Quartz writes no root page without index.md ----
function homePage(entries) {
  const notes = entries.filter((e) => e[0].endsWith(".md") && !e[0].startsWith("index."))
  const recent = [...notes].sort((a, b) => b[2] - a[2]).slice(0, 15)
  const folders = new Map()
  for (const [p] of notes) {
    const top = p.includes("/") ? p.split("/")[0] : null
    if (top) folders.set(top, (folders.get(top) ?? 0) + 1)
  }
  const base = (p) => p.replace(/\.md$/, "")
  const lines = ["---", "title: Main", "---", "", "## Folders", ""]
  for (const [name, n] of [...folders].sort((a, b) => b[1] - a[1])) {
    // Quartz folder pages live at the lowercased, hyphenated slug.
    const slug = name.toLowerCase().replace(/\s+/g, "-")
    lines.push(`- [${name}](${encodeURI(slug)}/) ${n} ${n === 1 ? "note" : "notes"}`)
  }
  lines.push("", "## Recently changed", "")
  // Full paths: a bare name can be ambiguous when two folders hold the same note name.
  for (const [p] of recent) lines.push(`- [[${base(p)}|${base(p).split("/").pop()}]]`)
  return lines.join("\n") + "\n"
}

// ---- stage: copy the renderable vault so index.md can exist without touching the mirror ----
function stage(entries) {
  const content = join(WORK, "content")
  rmSync(content, { recursive: true, force: true })
  mkdirSync(content, { recursive: true })
  cpSync(VAULT, content, {
    recursive: true,
    preserveTimestamps: true,
    filter: (src) => {
      const rel = relative(VAULT, src).split(sep)
      return !(rel[0] && IGNORED.has(rel[0]))
    },
  })
  writeHome(content, entries)
  return content
}

function writeHome(content, entries) {
  if (!existsSync(join(VAULT, "index.md"))) {
    // Written beside the tree and renamed in, so the watcher never reads half a page.
    const tmp = join(WORK, "index.md.new")
    writeFileSync(tmp, homePage(entries))
    const newest = Math.max(...entries.map((e) => e[2]), Date.now())
    utimesSync(tmp, new Date(newest), new Date(newest))
    renameSync(tmp, join(content, "index.md"))
    return true
  }
  return false
}

async function pagefindIndex(site, output) {
  const r = await run("nice", [PAGEFIND,
    "--site", site,
    "--output-path", join(output, "static/pagefind"),
    "--root-selector", 'article[data-quartz-component="ContentPage"]',
    "--exclude-selectors", "svg",
    "--quiet",
  ], { timeout: 300_000 })
  if (r.code !== 0) throw new Error(`pagefind failed: ${r.out.slice(-300)}`)
  const entry = JSON.parse(readFileSync(join(output, "static/pagefind/pagefind-entry.json"), "utf8"))
  const pages = Object.values(entry.languages).reduce((n, l) => n + l.page_count, 0)
  if (pages <= 0) throw new Error("pagefind indexed no pages")
  return pages
}

function currentName() {
  try {
    return readlinkSync(join(SITE, "current"))
  } catch {
    // catch-default: nothing published yet.
    return null
  }
}

function prune() {
  const keep = new Set([currentName(), status.build?.previous, enriching].filter(Boolean))
  const builds = readdirSync(SITE)
    .filter((n) => /^build-/.test(n) && !n.endsWith(".partial"))
    .sort()
    .reverse()
  let kept = 0
  for (const n of builds) {
    if (keep.has(n) || kept < KEEP_BUILDS) {
      kept++
      continue
    }
    rmSync(join(SITE, n), { recursive: true, force: true })
  }
}

// ---- rendering: one long-lived patched Quartz watcher, fed from the synced mirror ----
// Rebuilds reconcile the managed page/redirect outputs before the watcher signals
// completion. Startup, failures, overlay changes and nightly reconciliation still
// build into a clean tree; nginx keeps serving the last good snapshot until publish.
let quartz = null
let quartzRev = null
let staged = null // Map<relative path, signature> of what WORK/content holds
let lastFull = 0
let incrementalSinceFull = false
let pending = null // the batch handed to the watcher and not yet published
let forceFull = null

const signatures = (fp) => new Map(fp.entries.map(([path, size, mtime, ctime]) => [path, { signature: `${size}:${mtime}:${ctime}`, mtime }]))
// Quartz's watcher only sees files with an extension and no dot-segment (its content glob).
const watchable = (path) => /\.[^/]+$/.test(path) && !path.split("/").some((s) => s.startsWith("."))

function reconcileDue() {
  if (!incrementalSinceFull) return false
  const age = Date.now() - lastFull
  return age >= 48 * 3_600_000 || (age >= 20 * 3_600_000 && new Date().getUTCHours() === RECONCILE_HOUR_UTC)
}

function fullReason(rev) {
  if (!quartz) return "start"
  if (quartz.failed()) return `watcher-failed: ${String(quartz.failed().message ?? quartz.failed()).slice(0, 200)}`
  if (rev !== quartzRev) return "overlay-changed"
  if (forceFull) return forceFull
  if (!pending && reconcileDue()) return "nightly-reconcile"
  return null
}

async function snapshot(partial) {
  const started = performance.now()
  // Never hard-link to the mutable renderer output. rsync may hard-link only
  // against the previous *published* snapshot to avoid copying unchanged assets.
  const previous = currentName()
  const copy = await run("rsync", ["-a", "--modify-window=-1", "--exclude=/static/contentIndex.json",
    ...(previous ? [`--link-dest=${join(SITE, previous)}`] : []),
    `${quartz.output}/`, `${partial}/`], { timeout: BUILD_TIMEOUT })
  if (copy.code !== 0) throw new Error(`snapshot failed: ${copy.out.slice(-300)}`)
  return Math.round(performance.now() - started)
}

function publish(fp, rev, started, mode, partial, name, index, timings) {
  const indexAt = performance.now()
  if (!existsSync(join(partial, "index.html"))) throw new Error("Quartz did not render a home page")
  mkdirSync(join(partial, "static"), { recursive: true })
  writeSlimContentIndex(partial, index)
  const swapAt = performance.now()
  const previous = currentName()
  renameSync(partial, join(SITE, name))
  swapLink(SITE, "current", name)
  const finished = Date.now()
  status.build = {
    name,
    previous,
    hash: fp.hash,
    overlay: rev,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(finished).toISOString(),
    seconds: Math.round((finished - started) / 1000),
    notes: fp.notes,
    files: fp.files,
    mode,
  }
  status.lastError = null
  log("info", "published", { build: name, seconds: status.build.seconds, notes: fp.notes, mode,
    ...(PROFILE_QUARTZ && { timings: { ...timings, slimIndexMs: Math.round(swapAt - indexAt), swapMs: Math.round(performance.now() - swapAt) } }),
  })
}

const buildName = (started, fp) => `build-${new Date(started).toISOString().replace(/[-:]/g, "").slice(0, 15)}-${fp.hash.slice(0, 8)}`

async function fullBuild(fp, rev, reason) {
  const started = Date.now()
  const name = buildName(started, fp)
  const partial = join(SITE, `${name}.partial`)
  rmSync(partial, { recursive: true, force: true })
  log("info", "full_build", { reason })
  try {
    if (quartz) await quartz.close()
    quartz = null
    if (pending) {
      const abandoned = pending
      pending = null
      await abandoned.clone
      rmSync(abandoned.partial, { recursive: true, force: true })
    }
    forceFull = null
    const content = stage(fp.entries)
    const output = join(WORK, "quartz-output")
    renderQuartzConfig()
    const buildLog = join(WORK, "build.log")
    writeFileSync(buildLog, "")
    quartz = startQuartz({ cwd: QUARTZ, content, output, concurrency: CONCURRENCY,
      profile: PROFILE_QUARTZ, logProfile: (profile) => log("info", "quartz_profile", profile),
      log: (line) => {
        appendFileSync(buildLog, `${line}\n`)
        // Surface the watcher's rebuild timing and errors in the service log.
        if (/^(Done rebuilding|Rebuild failed|Content scan failed)|ERROR|Failed to/.test(line.trim())) {
          log(/Done rebuilding/.test(line) ? "info" : "warn", "quartz", { line: line.trim().slice(0, 300) })
        }
      } })
    await quartz.settle(null, BUILD_TIMEOUT)
    quartzRev = rev
    staged = signatures(fp)
    lastFull = Date.now()
    incrementalSinceFull = false
    const validateAt = performance.now()
    const index = readContentIndex(quartz.output)
    const validateMs = Math.round(performance.now() - validateAt)
    const snapshotMs = await snapshot(partial)
    publish(fp, rev, started, "full", partial, name, index, { validateMs, snapshotMs })
    return true
  } catch (e) {
    if (quartz) await quartz.close()
    quartz = null
    staged = null
    rmSync(partial, { recursive: true, force: true })
    status.lastError = { event: "build_failed", at: nowIso(), detail: String(e.message ?? e).slice(0, 600) }
    log("error", "build_failed", { detail: status.lastError.detail })
    return false
  }
}

// Hand the vault's changes since the last batch to the watcher. Returns the paths Quartz will
// rebuild for, or null when nothing it watches changed.
function stageChanges(fp) {
  const entries = signatures(fp)
  const changed = [...entries.keys()].filter((path) => entries.get(path).signature !== staged.get(path)?.signature)
  const removed = [...staged.keys()].filter((path) => !entries.has(path))
  if (!changed.length && !removed.length) return null
  const content = join(WORK, "content")
  for (const path of changed) {
    const dest = join(content, path)
    mkdirSync(dirname(dest), { recursive: true })
    // Rename from outside the watched tree so Quartz never sees a half-written file.
    const tmp = join(WORK, "note.new")
    copyFileSync(join(VAULT, path), tmp)
    const mtime = new Date(entries.get(path).mtime)
    utimesSync(tmp, mtime, mtime)
    renameSync(tmp, dest)
  }
  for (const path of removed) rmSync(join(content, path), { force: true })
  const watched = { changed: changed.filter(watchable), removed: removed.filter(watchable) }
  const events = [
    ...watched.changed.map((path) => ({ path, type: staged.has(path) ? "change" : "add" })),
    ...watched.removed.map((path) => ({ path, type: "delete" })),
  ]
  if (writeHome(content, fp.entries)) {
    // Removing an authored home replaces it with a generated one, not a deletion.
    const root = events.find((event) => event.path === "index.md")
    if (root) root.type = "change"
    else events.push({ path: "index.md", type: "change" })
    watched.removed = watched.removed.filter((path) => path !== "index.md")
    if (!watched.changed.includes("index.md")) watched.changed.push("index.md")
  }
  staged = entries
  log("info", "changes_staged", {
    changed: changed.length, removed: removed.length,
    sample: [...changed, ...removed.map((p) => `-${p}`)].slice(0, 5),
  })
  return events.length ? { ...watched, events } : null
}

// The renderer cannot write again until the parent stages and submits the next batch.
async function publishIncremental(fp, rev) {
  if (!quartz.complete(pending.id)) return false
  const validateAt = performance.now()
  const index = readContentIndex(quartz.output)
  const byPath = new Map(index.entries.map(([, note]) => [note.filePath, note.slug]))
  const stale = pending.changed.filter((path) => {
    if (!path.endsWith(".md")) return false
    const slug = byPath.get(path)
    if (!slug) return false // unlisted, draft or otherwise unpublished: nothing to check
    const html = join(quartz.output, `${slug}.html`)
    return !existsSync(html) || statSync(html).mtimeMs < pending.since - 1
  })
  if (stale.length) {
    forceFull = "stale-batch-output"
    log("warn", "incremental_invalid", { stale: stale.slice(0, 5) })
    return false
  }
  const lingering = pending.removed.filter((path) => byPath.has(path))
  if (lingering.length) {
    forceFull = "removed-still-indexed"
    log("warn", "incremental_invalid", { lingering: lingering.slice(0, 5) })
    return false
  }
  const validateMs = Math.round(performance.now() - validateAt)
  const { id, partial, clone } = pending
  const outputs = quartz.outputChanges(id)
  const snapshotAt = performance.now()
  try {
    const prepared = await clone
    if (prepared.error) throw prepared.error
    if (!quartz.complete(id)) return false
    applySnapshotDelta(partial, quartz.output, outputs, { skipIndex: true })
    const snapshotMs = Math.round(performance.now() - snapshotAt)
    const name = buildName(Date.now(), fp)
    publish(fp, rev, pending.since, "incremental", partial, name, index,
      { validateMs, snapshotMs, snapshotCloneMs: prepared.ms })
  } finally {
    rmSync(partial, { recursive: true, force: true })
  }
  incrementalSinceFull = true
  pending = null
  return true
}

function swapLink(dir, link, target) {
  const tmp = join(dir, `${link}.new`)
  rmSync(tmp, { force: true })
  symlinkSync(target, tmp)
  renameSync(tmp, join(dir, link))
}

let enriching = null
let attemptedEnrichment = null
let enrichmentRetryAt = 0
function refreshEnrichment() {
  const name = status.build?.name
  if (!name || enriching || name === status.enrichment?.build) return
  if (name === attemptedEnrichment && Date.now() < enrichmentRetryAt) return
  attemptedEnrichment = enriching = name
  const site = join(SITE, name)
  const output = join(STATUS_DIR, `index-${name}`)
  // A single low-priority job reads an immutable snapshot. If a newer build arrives,
  // it publishes immediately and the next job picks up the latest snapshot.
  void (async () => {
    try {
      rmSync(output, { recursive: true, force: true })
      mkdirSync(output)
      const pagesIndexed = await pagefindIndex(site, output)
      const lc = await run("nice", ["node", `${APP}/scripts/link-check.mjs`, site, join(output, "broken-links.json")], { timeout: BUILD_TIMEOUT })
      if (lc.code !== 0) throw new Error(`link check failed: ${lc.out.slice(-300)}`)
      const links = JSON.parse(lc.out.trim().split("\n").pop())
      const previous = existsSync(join(STATUS_DIR, "enriched")) ? readlinkSync(join(STATUS_DIR, "enriched")) : null
      swapLink(STATUS_DIR, "enriched", `index-${name}`)
      status.links = links
      status.enrichment = { build: name, finishedAt: nowIso(), pagesIndexed }
      for (const entry of readdirSync(STATUS_DIR)) {
        if (entry.startsWith("index-build-") && entry !== `index-${name}` && entry !== previous) {
          rmSync(join(STATUS_DIR, entry), { recursive: true, force: true })
        }
      }
      log("info", "enriched", { build: name, pagesIndexed, ...links })
    } catch (e) {
      log("error", "enrichment_failed", { build: name, detail: String(e.message ?? e).slice(0, 600) })
    } finally {
      enrichmentRetryAt = Date.now() + RETRY_INTERVAL
      enriching = null
      try {
        writeStatus()
      } catch (e) {
        log("error", "status_write_failed", { detail: String(e.message ?? e) })
      }
    }
  })()
}

let failedHash = null
let retryAt = 0
async function tick() {
  status.lastCheckedAt = nowIso()
  if (!existsSync(join(STATE, "configured"))) {
    status.state = "awaiting-setup"
    return
  }
  if (!existsSync(VAULT)) {
    status.state = "waiting-for-first-sync"
    return
  }
  if (!readLastSync()) {
    status.state = "waiting-for-first-sync"
    return
  }
  const rev = overlayRevision()
  // While a batch is in flight its fingerprint is the one we will publish;
  // skip re-walking the vault until the batch lands.
  const fp = pending && !fullReason(rev) ? pending.fp : vaultFingerprint()
  // A first sync still downloading looks like a partial vault: wait for the heartbeat.
  if (fp.notes === 0) {
    status.state = "waiting-for-first-sync"
    return
  }
  const reason = fullReason(rev)
  if (reason) {
    if (failedHash === `${fp.hash}:${rev}` && Date.now() < retryAt) return
    status.state = "building"
    writeStatus()
    const ok = await fullBuild(fp, rev, reason)
    failedHash = ok ? null : `${fp.hash}:${rev}`
    retryAt = Date.now() + RETRY_INTERVAL
    status.state = ok ? "serving" : "build-failed"
    if (ok) prune()
    return
  }
  // One batch in flight at a time: the watcher goes idle between batches, so every
  // publish copies a settled output even while the vault keeps changing.
  if (!pending) {
    try {
      const since = Date.now()
      const batch = stageChanges(fp)
      if (batch) {
        const previous = currentName()
        if (!previous) throw new Error("Incremental publish has no baseline")
        const partial = join(SITE, ".incremental.partial")
        rmSync(partial, { recursive: true, force: true })
        const id = quartz.submit(batch.events)
        // Start the metadata-only clone while Quartz renders. Do not apply any
        // writes or expose the candidate until this exact batch has acknowledged.
        const cloneAt = performance.now()
        const clone = cloneSnapshot(join(SITE, previous), partial, { timeout: INCREMENTAL_TIMEOUT })
          .then(() => ({ ms: Math.round(performance.now() - cloneAt) }), (error) => ({ error }))
        pending = { ...batch, fp, since, id, partial, clone }
      }
    } catch (error) {
      forceFull = "staging-failed"
      throw error
    }
  }
  if (!pending) {
    status.state = "serving"
    return
  }
  status.state = "building"
  let published
  try {
    published = await publishIncremental(fp, rev)
  } catch (error) {
    forceFull = "incremental-publish-failed"
    throw error
  }
  if (published) {
    status.state = "serving"
    prune()
    return
  }
  const waited = Date.now() - pending.since
  if (waited > INCREMENTAL_TIMEOUT) {
    forceFull = "incremental-timeout"
  }
  if (forceFull) log("warn", "incremental_fallback", { reason: forceFull, waitedSeconds: Math.round(waited / 1000) })
}

// Resume after a restart: the served build's metadata lives next to it.
function loadServed() {
  const cur = currentName()
  if (!cur) return
  try {
    const meta = JSON.parse(readFileSync(join(STATUS_DIR, "status.json"), "utf8"))
    if (meta.build?.name === cur) {
      status.build = meta.build
      status.links = meta.links
      status.enrichment = meta.enrichment ?? null
    }
  } catch {
    // catch-default: no usable previous status; the next tick rebuilds once.
  }
}

// Filesystem events are wake hints, not the source of truth: the regular
// fingerprint scan still catches dropped events, deletes, and watcher failures.
const VAULT_DEBOUNCE = 400
const VAULT_MAX_DEBOUNCE = 2_000
let vaultWatcher
let watchRetryAt = 0
let firstVaultEvent = null
let vaultWakeAt = Infinity
let rescheduleVaultWait

function ensureVaultWatcher() {
  if (vaultWatcher || performance.now() < watchRetryAt || !existsSync(VAULT)) return
  const failed = (error) => {
    vaultWatcher?.close()
    vaultWatcher = undefined
    watchRetryAt = performance.now() + RETRY_INTERVAL
    log("warn", "vault_watch_unavailable", { detail: String(error.code ?? error.message) })
  }
  try {
    vaultWatcher = watch(VAULT, { recursive: true, persistent: false }, (_type, path) => {
      if (path && IGNORED.has(path.split(sep, 1)[0])) return
      const now = performance.now()
      firstVaultEvent ??= now
      vaultWakeAt = Math.min(now + VAULT_DEBOUNCE, firstVaultEvent + VAULT_MAX_DEBOUNCE)
      rescheduleVaultWait?.()
    })
    vaultWatcher.on("error", failed)
    log("info", "vault_watch_ready", { debounceMs: VAULT_DEBOUNCE })
  } catch (error) {
    failed(error)
  }
}

function waitForVaultOrScan() {
  const safetyScanAt = performance.now() + INTERVAL
  return new Promise((resolve) => {
    let timer
    rescheduleVaultWait = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        rescheduleVaultWait = undefined
        resolve()
      }, Math.max(0, Math.min(vaultWakeAt, safetyScanAt) - performance.now()))
    }
    rescheduleVaultWait()
  })
}

let stopping = false
for (const sig of ["SIGTERM", "SIGINT"]) process.once(sig, async () => {
  stopping = true
  vaultWatcher?.close()
  if (quartz) await quartz.close()
  process.exit(0)
})

loadServed()
log("info", "started", { siteHost: SITE_HOST, intervalSeconds: INTERVAL / 1000 })
while (!stopping) {
  ensureVaultWatcher()
  // Pending batches own their snapshot. Retain notifications until the next
  // tick that can scan, including any changes during a startup or full build.
  if (!pending) {
    firstVaultEvent = null
    vaultWakeAt = Infinity
  }
  try {
    await tick()
  } catch (e) {
    status.lastError = { event: "tick_failed", at: nowIso(), detail: String(e.message ?? e).slice(0, 600) }
    log("error", "tick_failed", { detail: status.lastError.detail })
  }
  writeStatus()
  refreshEnrichment()
  if (status.state === "serving" && !pending) await waitForVaultOrScan()
  else {
    const wait = status.state === "awaiting-setup" || status.state === "waiting-for-first-sync" ? 15_000
      : pending ? 250 : INTERVAL
    await new Promise((r) => setTimeout(r, wait))
  }
}

// Real-vault check for the viewer, run inside the `web` service next to the Quartz build it replaces.
// Prints aggregate counts and timings only: never a note path, title or body (log lines go to
// Railway). Checks: every URL Quartz serves resolves in the viewer; link, backlink and tag counts
// agree with Quartz's content index; render and search latency are measured on the real vault.
// Usage (inside the container): node --experimental-strip-types scripts/parity-app.mjs <run-id>
import { createHash } from "node:crypto"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"

const runId = process.argv[2] ?? "manual"
const SITE = process.env.QUARTZ_SITE ?? "/data/site/current"
const VAULT = process.env.VAULT_DIR ?? "/data/vault"
process.env.VAULT_DIR = VAULT
const say = (o) => console.log(JSON.stringify({ time: new Date().toISOString(), service: "obsidian-web-parity", run: runId, ...o }))
const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor((p / 100) * a.length))] : 0)
const r1 = (n) => Math.round(n * 10) / 10
const tag = (s) => createHash("sha256").update(s).digest("hex").slice(0, 8)

const { app, vault } = await import("../app/server.ts")
const { initRenderer, renderCached } = await import("../app/markdown.ts")
const { matchTitles, parseQuery } = await import("../app/static/match.js")
const { passageSearch, cortexConfigured } = await import("../app/cortex.ts")
await initRenderer()
const t0 = Date.now()
await vault.start()
say({ event: "index", notes: vault.notes.size, assets: vault.assets.size, ms: Date.now() - t0, unresolved: vault.unresolved.length })

// 1. Every URL Quartz serves resolves.
const skipExt = /\.(css|js|xml|txt|json|ico|map|webmanifest)$/
function* walk(dir, rel = "") {
  for (const e of readdirSync(join(dir, rel), { withFileTypes: true })) {
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) {
      if (r === "static" || r.startsWith("static/")) continue
      yield* walk(dir, r)
    } else yield r
  }
}
const urls = []
for (const f of walk(SITE)) {
  if (f === "404.html") continue
  if (f.endsWith(".html")) {
    const p = f === "index.html" ? "/" : f.endsWith("/index.html") ? `/${f.slice(0, -10)}/` : `/${f.slice(0, -5)}`
    urls.push({ kind: "page", url: p.split("/").map(encodeURIComponent).join("/") })
  } else if (!skipExt.test(f)) urls.push({ kind: "asset", url: `/${f.split("/").map(encodeURIComponent).join("/")}` })
}
const byKind = { page: { total: 0, ok: 0 }, asset: { total: 0, ok: 0 } }
const missing = []
for (const u of urls) {
  byKind[u.kind].total++
  const res = await app.request(u.url)
  if (res.status === 200 || res.status === 302 || res.status === 304) byKind[u.kind].ok++
  else missing.push(tag(u.url))
  await res.arrayBuffer().catch(() => undefined)
}
say({ event: "urls", pages: byKind.page, assets: byKind.asset, missing: missing.length, missingIds: missing.slice(0, 20) })

// 2. Link, backlink and tag counts against Quartz's content index.
let q
try {
  q = JSON.parse(readFileSync(join(SITE, "static/contentIndex.json"), "utf8"))
} catch {
  q = null
}
if (q) {
  const simple = (s) => (s.endsWith("/index") ? s.slice(0, -5) : s === "index" ? "" : s)
  let notes = 0
  let inApp = 0
  let linkEq = 0
  let linkQuartzOnly = 0
  let linkAppOnly = 0
  let tagEq = 0
  let tagMismatch = 0
  let qLinks = 0
  let aLinks = 0
  let qBack = 0
  let aBack = 0
  const qBackMap = new Map()
  const appBackCount = new Map()
  for (const [path, srcs] of vault.backlinks) appBackCount.set(path, srcs.size)
  for (const entry of Object.values(q)) {
    if (!entry.filePath || !entry.filePath.endsWith(".md")) continue
    notes++
    const note = vault.bySlug.get(entry.slug)
    if (!note) continue
    inApp++
    const ql = new Set((entry.links ?? []).map(simple))
    const al = new Set((vault.resolvedLinks.get(note.path) ?? []).filter((l) => l.to.kind === "note" && !l.ref.embed).map((l) => simple(l.to.note.slug)))
    al.delete(simple(note.slug))
    ql.delete(simple(note.slug))
    qLinks += ql.size
    aLinks += al.size
    let onlyQ = 0
    let onlyA = 0
    for (const x of ql) if (!al.has(x)) onlyQ++
    for (const x of al) if (!ql.has(x)) onlyA++
    if (!onlyQ && !onlyA) linkEq++
    linkQuartzOnly += onlyQ
    linkAppOnly += onlyA
    for (const x of ql) qBackMap.set(x, (qBackMap.get(x) ?? 0) + 1)
    const qt = new Set((entry.tags ?? []).map(String))
    const frontTags = new Set(note.tags)
    let sub = true
    for (const t of qt) if (!frontTags.has(t)) sub = false
    if (sub) tagEq++
    else tagMismatch++
  }
  for (const v of qBackMap.values()) qBack += v
  for (const [path, n] of appBackCount) aBack += n
  say({ event: "links", quartzNotes: notes, matchedInApp: inApp, linkSetsEqual: linkEq, linksOnlyInQuartz: linkQuartzOnly, linksOnlyInApp: linkAppOnly, quartzLinkTotal: qLinks, appLinkTotal: aLinks, quartzBacklinkTotal: qBack, appBacklinkTotal: aBack, quartzTagsAllPresentInApp: tagEq, tagMismatch })
} else say({ event: "links", skipped: "no Quartz content index" })

// 3. Render and title-match timings on the real vault.
const all = [...vault.notes.values()]
const rt = []
for (const n of all) {
  const s = performance.now()
  renderCached(vault, n)
  rt.push(performance.now() - s)
}
say({ event: "render", notes: all.length, p50Ms: r1(pct(rt, 50)), p95Ms: r1(pct(rt, 95)), p99Ms: r1(pct(rt, 99)), maxMs: r1(Math.max(...rt)) })
const items = all.filter((n) => !n.unlisted).map((n) => [n.title, "", n.path, n.modified ?? n.mtimeMs, n.type, n.aliases, n.tags.map((t) => t.toLowerCase())])
const qs = []
for (let i = 0; i < 60; i++) {
  const n = all[(i * 7919) % all.length]
  const w = n.title.toLowerCase().split(/\s+/)[0] ?? ""
  for (let k = 1; k <= Math.min(5, w.length); k++) qs.push(w.slice(0, k))
}
const tt = []
for (const text of qs) {
  const f = parseQuery(text)
  const s = performance.now()
  matchTitles(items, f, 8)
  tt.push(performance.now() - s)
}
say({ event: "title_match", titles: items.length, queries: tt.length, p50Ms: r1(pct(tt, 50)), p95Ms: r1(pct(tt, 95)), maxMs: r1(Math.max(...tt)) })

// 4. Passage search through vault-cortex: latency of the call a keystroke would trigger.
if (cortexConfigured()) {
  const lat = []
  let errors = 0
  const modes = {}
  for (let i = 0; i < 30; i++) {
    const n = all[(i * 104729) % all.length]
    const words = n.title.split(/\s+/).slice(0, 2).join(" ")
    if (words.length < 3) continue
    const res = await passageSearch(words, {}, 14)
    if (res.error) errors++
    else {
      lat.push(res.ms)
      modes[res.mode] = (modes[res.mode] ?? 0) + 1
    }
  }
  say({ event: "passage_search", calls: lat.length + errors, errors, modes, p50Ms: pct(lat, 50), p95Ms: pct(lat, 95), maxMs: Math.max(0, ...lat) })
} else say({ event: "passage_search", skipped: "VAULT_CORTEX_URL or VAULT_CORTEX_TOKEN not set" })
say({ event: "done" })
process.exit(0)

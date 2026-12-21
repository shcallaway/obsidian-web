// Real-vault check for the viewer, run inside the `web` service next to the Quartz build it replaces.
// Prints aggregate counts and timings only: never a note path, title or body (log lines go to
// Railway). Checks: every URL Quartz serves resolves in the viewer; link, backlink and tag counts
// agree with Quartz's content index; render and search latency are measured on the real vault.
// Usage (inside the container): node --experimental-strip-types scripts/parity-app.mjs <run-id>
import { createHash } from "node:crypto"
import { slugifyFilePath } from "@quartz-community/utils"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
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
const { tokenize } = await import("../app/obsidian.ts")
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
const folderOk = (raw, l) => { for (const n of vault.notes.values()) { const d = n.slug.toLowerCase(); if (d.startsWith(l + "/")) return true } return false }
const urls = []
for (const f of existsSync(SITE) ? walk(SITE) : []) {
  if (f === "404.html") continue
  if (f.endsWith(".html")) {
    const p = f === "index.html" ? "/" : f.endsWith("/index.html") ? `/${f.slice(0, -10)}/` : `/${f.slice(0, -5)}`
    urls.push({ kind: "page", url: p.split("/").map(encodeURIComponent).join("/") })
  } else if (!skipExt.test(f)) urls.push({ kind: "asset", url: `/${f.split("/").map(encodeURIComponent).join("/")}` })
}
const SKIP_RENDER = runId.startsWith("diag")
const inc = (o, k) => { o[k] = (o[k] ?? 0) + 1 }
const top = (o, n = 12) => Object.fromEntries(Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n))
const html = (f) => { try { return readFileSync(join(SITE, f), "utf8") } catch { return "" } }
// 1. Every URL Quartz serves resolves (cheap lookup, no render).
const byKind = { page: { total: 0, ok: 0 }, asset: { total: 0, ok: 0 } }
const miss = {}
for (const u of urls) {
  byKind[u.kind].total++
  const raw = decodeURIComponent(u.url).replace(/^\/+|\/+$/g, "")
  const l = raw.toLowerCase()
  const ok = raw === "" || vault.bySlug.has(raw) || vault.bySlug.has(l) || vault.bySlug.has(`${l}/index`) || vault.assetBySlug.has(raw) || vault.assetBySlug.has(l) || vault.aliasToSlug.has(raw) || vault.aliasToSlug.has(l) || (raw === "tags") || (raw.startsWith("tags/")) || folderOk(raw, l)
  if (ok) byKind[u.kind].ok++
  else {
    const body = html(`${raw}.html`) || html(`${raw}/index.html`)
    const isRedirect = body.includes('http-equiv="refresh"')
    let cat = `${u.kind} ${isRedirect ? "redirect" : "page"}`
    if (isRedirect) {
      const m = body.match(/url=([^"'>]+)/i)
      let tgt = ""
      try { tgt = decodeURIComponent((m?.[1] ?? "").replace(/^(\.\.\/)+|^\.\//, "").replace(/^\/+/, "").replace(/#.*$/, "").replace(/\/+$/, "")) } catch { tgt = "" }
      const tn = vault.bySlug.get(tgt) ?? vault.bySlug.get(tgt.toLowerCase())
      const last = raw.split("/").pop().toLowerCase()
      const aliasHit = tn ? tn.aliases.some((a) => slugifyFilePath(`${a}.md`).toLowerCase() === last) : false
      const sameDir = tn ? (tn.slug.includes("/") ? tn.slug.slice(0, tn.slug.lastIndexOf("/")).toLowerCase() : "") === (raw.includes("/") ? raw.slice(0, raw.lastIndexOf("/")).toLowerCase() : "") : false
      cat += ` target:${tn ? "note" : "none"} alias:${aliasHit} sameDir:${sameDir} nestedNote:${tn ? tn.slug.includes("/") : "-"} urlNested:${raw.includes("/")}`
    }
    inc(miss, cat)
  }
}
say({ event: "urls", pages: byKind.page, assets: byKind.asset, missing: Object.values(miss).reduce((a, b) => a + b, 0), kinds: top(miss, 25) })

// 2. Link, backlink and tag counts against Quartz's content index.
let q
try { q = JSON.parse(readFileSync(existsSync(join(SITE, "static/contentIndex.json")) ? join(SITE, "static/contentIndex.json") : "/data/state/quartz-reference/contentIndex.json", "utf8")) } catch { q = null }
if (q) {
  const simple = (s) => (s.endsWith("/index") ? s.slice(0, -5) : s === "index" ? "" : s)
  const unmatched = {}
  const diff = {}
  let notes = 0
  let inApp = 0
  let linkEq = 0
  let onlyQtot = 0
  let onlyAtot = 0
  let tagEq = 0
  let tagMismatch = 0
  const tagDiff = {}
  for (const entry of Object.values(q)) {
    if (!entry.filePath || !entry.filePath.endsWith(".md")) continue
    notes++
    const note = vault.bySlug.get(entry.slug)
    if (!note) {
      const fp = entry.filePath
      const alt = vault.notes.get(fp) ?? vault.notes.get(fp.replace(/^content\//, ""))
      inc(unmatched, [existsSync(join(VAULT, fp)) || existsSync(join(VAULT, fp.replace(/^content\//, ""))) ? "onDisk" : "notOnDisk", alt ? "appHasPath" : "appNoPath", vault.bySlug.has(entry.slug.toLowerCase()) ? "slugCase" : "slugNone", "top:" + tag(fp.replace(/^content\//, "").split("/")[0]), fp.endsWith("/index.md") ? "index" : "plain"].join(" "))
      continue
    }
    inApp++
    const ql = new Set((entry.links ?? []).map(simple))
    const al = new Set((vault.resolvedLinks.get(note.path) ?? []).filter((l) => l.to.kind === "note" && !l.ref.embed).map((l) => simple(l.to.note.slug)))
    al.delete(simple(note.slug)); ql.delete(simple(note.slug))
    let oq = 0
    let oa = 0
    for (const x of ql) if (!al.has(x)) {
      oq++
      const t = vault.bySlug.get(x) ?? vault.bySlug.get(`${x}/index`) ?? vault.bySlug.get(x.replace(/\/$/, ""))
      const isAsset = vault.assetBySlug.has(x)
      const isTag = x.startsWith("tags/")
      const isFolder = folderOk(x.replace(/\/$/, ""), x.replace(/\/$/, "").toLowerCase())
      const appRef = (vault.resolvedLinks.get(note.path) ?? []).filter((l) => l.ref.embed).some((l) => l.to.kind === "note" && simple(l.to.note.slug) === x)
      let feat = ""
      if (t) {
        let src = ""
        try { src = readFileSync(join(VAULT, note.path), "utf8") } catch { src = "" }
        const fmEnd = src.startsWith("---") ? src.indexOf("\n---", 3) : -1
        const fm = fmEnd > 0 ? src.slice(0, fmEnd) : ""
        const body = fmEnd > 0 ? src.slice(fmEnd) : src
        const base = t.path.slice(t.path.lastIndexOf("/") + 1, -3).toLowerCase()
        const low = (v) => v.toLowerCase()
        const inFm = low(fm).includes(base)
        const wl = low(body).includes(`[[${base}`) || low(body).includes(`/${base}|`) || low(body).includes(`/${base}]]`) || low(body).includes(`/${base}#`)
        const ml = low(body).includes("](") && (low(body).includes(encodeURI(base)) || low(body).includes(base.replace(/ /g, "%20")))
        const appRefs = (vault.resolvedLinks.get(note.path) ?? []).filter((l) => low(l.ref.target).includes(base))
        feat = ` fm:${inFm} wl:${wl} ml:${ml} appRef:${appRefs.length ? appRefs.map((l) => l.to.kind + (l.ref.embed ? "E" : "")).join("+") : "none"} backlinkInApp:${vault.backlinks.get(t.path)?.has(note.path) ?? false}`
      }
      inc(diff, [t ? `targetIsNote${feat}` : isAsset ? "targetIsAsset" : isTag ? "targetIsTag" : isFolder ? "targetIsFolder" : "targetUnknown", appRef ? "appHasAsEmbed" : "-"].join(" "))
    }
    for (const x of al) if (!ql.has(x)) oa++
    if (!oq && !oa) linkEq++
    onlyQtot += oq; onlyAtot += oa
    const qt = new Set((entry.tags ?? []).map(String))
    let sub = true
    for (const t of qt) if (!vault.tags.get(t)?.has(note.path)) {
      sub = false
      const keys = Object.keys(note.props)
      const raw = JSON.stringify(note.props.tags ?? note.props.tag ?? "")
      const inline = (note.tags ?? []).some((x) => x.toLowerCase() === t.toLowerCase())
      let src = ""
      try { src = readFileSync(join(VAULT, note.path), "utf8") } catch { src = "" }
      const fmEnd = src.startsWith("---") ? src.indexOf("\n---", 3) : -1
      const body = fmEnd > 0 ? src.slice(fmEnd + 4) : src
      let where = "notFound"
      try {
      const esc = t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
      const re = new RegExp(`#${esc}(?![\\p{L}\\p{N}_/-])`, "giu")
      const all = [...body.matchAll(re)]
      const m = all.find((x) => x.index === 0 || /\s/.test(body[x.index - 1])) ?? all[0]
      if (m) {
        const lineStart = body.lastIndexOf("\n", m.index) + 1
        const lineEnd = body.indexOf("\n", m.index)
        const line = body.slice(lineStart, lineEnd === -1 ? undefined : lineEnd)
        const bc = m.index === 0 ? "BOL" : body[m.index - 1]
        const prevChar = /[\p{L}\p{N}]/u.test(bc) ? "alnum" : /\s/.test(bc) ? "space" : bc
        const before = body.slice(0, m.index)
        const fences = (before.match(/^\s{0,3}(```|~~~)/gm) ?? []).length
        const tokHit = tokenize(body).some((x) => x.t === "tag" && x.v.toLowerCase() === t.toLowerCase())
        const lineTokHit = tokenize(line).some((x) => x.t === "tag" && x.v.toLowerCase() === t.toLowerCase())
        const html = /<[a-zA-Z/][^>]*>/.test(line)
        where = [`occ:${all.length}`, `prev:${prevChar}`, `fence:${fences % 2 === 1}`, `tokenizeBody:${tokHit}`, `tokenizeLine:${lineTokHit}`, `htmlOnLine:${html}`, `lineStartsHash:${line.startsWith("#")}`, `indented:${/^( {4}|\t)/.test(line)}`, `list:${/^\s*([-*+]|\d+\.)\s/.test(line)}`, `tf:${[/\d/.test(t) ? "digit" : "", t.includes("-") ? "dash" : "", t.includes("_") ? "us" : "", /[A-Z]/.test(t) ? "upper" : "", /[^\p{L}\p{N}_\-/]/u.test(t) ? "odd" : "", t.split("/").length > 2 ? "deep" : ""].join("")}`, `next:${/[\p{L}\p{N}\s]/u.test(body[m.index + 1 + t.length] ?? " ") ? "ws" : body[m.index + 1 + t.length]}`].join(" ")
      }
      } catch {
        where = "error"
      }
      inc(tagDiff, `${t.includes("/") ? "nested" : "plain"} caseOnly:${inline} ${where}`)
    }
    if (sub) tagEq++; else tagMismatch++
  }
  say({ event: "links", quartzNotes: notes, matchedInApp: inApp, unmatched: top(unmatched, 20), linkSetsEqual: linkEq, linksOnlyInQuartz: onlyQtot, linksOnlyInApp: onlyAtot, onlyQuartzKinds: top(diff, 16), quartzTagsAllPresentInApp: tagEq, tagMismatch, tagDiff: top(tagDiff, 24) })
} else say({ event: "links", skipped: "no Quartz content index" })
if (SKIP_RENDER) { say({ event: "done" }); process.exit(0) }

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

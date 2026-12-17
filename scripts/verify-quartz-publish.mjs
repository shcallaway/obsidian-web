// Operator verification against a disposable, private corpus. Never prints note paths or bodies.
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { cp, mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { startQuartz } from "./quartz-watch.mjs"
import { applySnapshotDelta, cloneSnapshot } from "./snapshot-delta.mjs"

const args = process.argv.slice(2)
if (args.includes("--help") || args.length !== 3) {
  console.log("Usage: node scripts/verify-quartz-publish.mjs <stock Quartz dir> <patched Quartz dir> <disposable vault snapshot>")
  process.exit(args.includes("--help") ? 0 : 2)
}
const [stock, patched, content] = args.map((x) => resolve(x))
if (stock === patched) throw new Error("Use two separate Quartz checkouts")
const temp = await mkdtemp(join(tmpdir(), "quartz-verify-"))
const cold = join(temp, "cold")
const live = join(temp, "watch")
const fresh = join(temp, "fresh")
const baseline = join(temp, "patched-baseline")
const probe = `quartz-parity-${randomUUID()}`
const note = join(content, "Hermes", probe, `${probe}.md`)
const asset = join(dirname(note), `${probe}.txt`)
const concurrency = "2"
const timeout = 15 * 60_000
process.env.QUARTZ_TRACK_NOTE_DEPENDENCIES = "1"
// Give the pinned date transformer's build-time fallbacks the same input in
// each comparison. Scope the hook to this module: Chokidar also uses new Date()
// for elapsed time, so freezing the global clock breaks real watch behavior.
const renderClock = `
import { registerHooks } from "node:module";
registerHooks({
  load(url, context, nextLoad) {
    const result = nextLoad(url, context);
    if (!new URL(url).pathname.endsWith("/node_modules/@quartz-community/created-modified-date/dist/index.js")) return result;
    const source = result.source.toString();
    const fallback = "/* @__PURE__ */ new Date()";
    if (source.split(fallback).length !== 3) throw new Error("Quartz date fallback changed; recheck parity hook");
    return { ...result, source: source.replaceAll(fallback, "new Date(${Date.now()})") };
  }
});`
process.env.NODE_OPTIONS = `${process.env.NODE_OPTIONS ?? ""} --import=data:text/javascript,${encodeURIComponent(renderClock)}`.trim()
let watcher
let created = false

async function build(cwd, output) {
  await new Promise((ok, fail) => {
    const child = spawn(process.execPath, ["quartz/bootstrap-cli.mjs", "build", "-d", content,
      "-o", output, "--concurrency", concurrency], { cwd, stdio: "ignore", timeout })
    child.on("error", fail)
    child.on("exit", (code, signal) => code === 0 ? ok() : fail(new Error(`Quartz exited: ${code ?? signal}`)))
  })
}

async function manifest(dir, normalize) {
  const files = new Map()
  async function visit(rel) {
    for (const entry of await readdir(join(dir, rel), { withFileTypes: true })) {
      const file = join(rel, entry.name)
      if (entry.isDirectory()) await visit(file)
      if (!entry.isFile()) continue
      let bytes = await readFile(join(dir, file))
      if (normalize && file.endsWith(".html")) {
        bytes = normalizeGeneratedIds(bytes.toString())
      }
      files.set(file, createHash("sha256").update(bytes).digest("hex"))
    }
  }
  await visit("")
  return files
}

// Fixed buckets only: no vault-derived filenames, URLs, hashes or HTML in logs.
async function outputKind(dir, path) {
  if (path === "static/contentIndex.json") return "contentIndex"
  if (!path.endsWith(".html")) return "asset"
  const html = await readFile(join(dir, path), "utf8")
  if (/<meta\s[^>]*http-equiv=["']refresh["']/i.test(html)) return "redirect"
  if (path.startsWith("tags/")) return "tagHtml"
  if (path.endsWith("/index.html") || path === "index.html") return "indexHtml"
  return "otherHtml"
}

const explorer = /(aria-controls="explorer-|id="explorer-)\d+(?=")/g
const normalizeExplorer = (html) => html.replace(explorer, (_, prefix) => `${prefix}0`)
const normalizeGeneratedIds = (html) => normalizeExplorer(html)
  .replace(/(<button\b[^>]*class="(?:collapsed )?toc-header"[^>]*aria-controls="toc-)\d+(?=")/g, (_, prefix) => `${prefix}0`)
  .replace(/(<ul\b[^>]*class="(?:collapsed )?toc-content overflow"[^>]*id="toc-)\d+(?=")/g, (_, prefix) => `${prefix}0`)

// Use Quartz's locked HTML parser only for mismatches, never for equality. Report
// only allowlisted rendering regions at the byte-diff boundaries, never snippets.
let parseHtml
// Several community plugins render unmarked elements; the renderer does not
// wrap them in data-quartz-component. Only use known layout/component classes.
const componentRegions = new Map([
  ["backlinks", "backlinks"], ["breadcrumbs", "breadcrumbs"], ["breadcrumb-container", "breadcrumbs"],
  ["content-meta", "contentMeta"], ["toc", "toc"], ["graph", "graph"], ["explorer", "explorer"],
  ["sidebar", "sidebar"], ["page-header", "pageHeader"], ["center", "main"],
])
const diagnosticTags = new Set(["html", "body", "div", "ul", "li", "a", "p", "span", "button", "aside",
  "footer", "header", "main", "nav", "script", "style", "time", "table", "details", "summary"])
function renderRegions(a, b) {
  parseHtml ??= createRequire(join(patched, "package.json"))("parse5").parse
  let start = 0, suffix = 0
  const shortest = Math.min(a.length, b.length)
  while (start < shortest && a[start] === b[start]) start++
  while (suffix < shortest - start && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++
  function regions(html) {
    const doc = parseHtml(html, { sourceCodeLocationInfo: true })
    function at(node, offset, region = "page") {
      const loc = node.sourceCodeLocation
      if (loc && (offset < loc.startOffset || offset >= loc.endOffset)) return null
      const attrs = node.attrs ?? []
      const cls = attrs.find(({ name }) => name === "class")?.value.split(/\s+/) ?? []
      const component = attrs.find(({ name }) => name === "data-quartz-component")?.value
      if (node.tagName === "head") region = "head"
      else if (component === "Breadcrumbs") region = "breadcrumbs"
      else if (component === "Backlinks") region = "backlinks"
      else if (component === "ContentMeta") region = "contentMeta"
      else if (cls.includes("bases-page")) region = "bases"
      else if (node.tagName === "blockquote" && cls.includes("transclude")) region = "transclude"
      else if (attrs.some(({ name }) => name === "data-rehype-pretty-code-figure")) region = "highlightedCode"
      else if (node.tagName === "pre") region = "codeBlock"
      else if (node.tagName === "article") region = "article"
      else if (region === "page" || region === "main" || region === "sidebar") {
        region = cls.map((name) => componentRegions.get(name)).find(Boolean) ?? region
      }
      for (const child of node.childNodes ?? []) {
        const match = at(child, offset, region)
        if (match) return match
      }
      const attr = ["href", "src", "class", "style", "id", "datetime", "data-token-type"]
        .find((name) => loc?.attrs?.[name]?.startOffset <= offset && offset < loc.attrs[name].endOffset)
      if (attr) return `${region}:${attr}`
      if (diagnosticTags.has(node.tagName)) {
        const part = loc?.startTag?.endOffset > offset ? "open" : loc?.endTag?.startOffset <= offset ? "close" : "body"
        return `${region}:${node.tagName}:${part}`
      }
      if (node.nodeName === "#text" && loc) return `${region}:text`
      return region
    }
    const end = html.length - suffix
    return end > start ? [at(doc, start), at(doc, end - 1)] : []
  }
  return new Set([...regions(a), ...regions(b)])
}

// Diagnose byte differences without accepting them or logging vault-derived values.
function htmlDifference(a, b) {
  if (normalizeExplorer(a) === normalizeExplorer(b)) return "explorerIds"
  const times = /(<time\b[^>]*\bdatetime=")[^"]*("[^>]*>)[^<]*(<\/time>)/g
  if (a.replace(times, "$1$2$3") === b.replace(times, "$1$2$3")) return "timeElements"
  const split = (html) => {
    const end = html.indexOf("</head>")
    return end < 0 ? ["", html] : [html.slice(0, end), html.slice(end)]
  }
  const [aHead, aBody] = split(a), [bHead, bBody] = split(b)
  if (aBody === bBody) return "headOnly"
  if (aHead !== bHead) return "headAndBody"
  return "bodyOnly"
}

async function compare(label, a, b, { normalize = false, startup, seen, coldDifferences } = {}) {
  const [left, right] = await Promise.all([manifest(a, normalize), manifest(b, normalize)])
  let missing = 0, extra = 0, different = 0, differentInEarlierScenarios = 0
  let watchUnchangedSinceStartup = 0, freshUnchangedSinceStartup = 0, differentInCold = 0
  const mismatches = {}, htmlDifferences = {}, htmlRegions = {}
  const differingPaths = new Set()
  const count = (key) => { mismatches[key] = (mismatches[key] ?? 0) + 1 }
  for (const [path, hash] of left) {
    if (!right.has(path)) {
      missing++
      count(`missing:${await outputKind(a, path)}`)
    } else if (right.get(path) !== hash) {
      different++
      differingPaths.add(path)
      if (coldDifferences?.has(path)) differentInCold++
      const [from, to] = await Promise.all([outputKind(a, path), outputKind(b, path)])
      count(`different:${from}->${to}`)
      if (seen?.has(path)) differentInEarlierScenarios++
      seen?.add(path)
      if (startup?.get(path) === hash) watchUnchangedSinceStartup++
      if (startup?.get(path) === right.get(path)) freshUnchangedSinceStartup++
      if (path.endsWith(".html")) {
        const [before, after] = await Promise.all([readFile(join(a, path), "utf8"), readFile(join(b, path), "utf8")])
        const kind = htmlDifference(before, after)
        htmlDifferences[kind] = (htmlDifferences[kind] ?? 0) + 1
        const regions = [...renderRegions(normalize ? normalizeGeneratedIds(before) : before,
          normalize ? normalizeGeneratedIds(after) : after)]
        for (const region of regions) htmlRegions[region] = (htmlRegions[region] ?? 0) + 1
        if (process.env.QUARTZ_PARITY_LOG_SLUGS === "1") {
          // Private operator logs opt in to paths, never HTML or note text.
          console.log(JSON.stringify({ label, mismatchSlug: path.slice(0, -5), kind, regions,
            ...(startup && {
              watchMatchesStartup: startup.get(path) === hash,
              freshMatchesStartup: startup.get(path) === right.get(path),
              differsInCold: coldDifferences?.has(path) ?? false,
            }),
          }))
        }
      }
    }
  }
  for (const path of right.keys()) {
    if (left.has(path)) continue
    extra++
    count(`extra:${await outputKind(b, path)}`)
  }
  const watchDiagnostics = startup ? { differentInEarlierScenarios, watchUnchangedSinceStartup, freshUnchangedSinceStartup, differentInCold } : {}
  console.log(JSON.stringify({ label, files: left.size, missing, extra, different, mismatches, htmlDifferences, htmlRegions, ...watchDiagnostics }))
  return { matches: missing === 0 && extra === 0 && different === 0, differingPaths, left }
}

try {
  await build(stock, cold)
  watcher = startQuartz({ cwd: patched, content, output: live, concurrency, profile: true,
    log: () => {}, logProfile: ({ rebuildMs, parseDoneMs, dispatcher, emitters }) => {
      const writes = Object.fromEntries(Object.entries(emitters).map(([name, stats]) => [name, stats.files]))
      console.log(JSON.stringify({ rebuildMs, parseDoneMs, dispatcher, writes }))
    } })
  await watcher.settle(null, timeout)
  const coldComparison = await compare("stock full vs patched startup", cold, live, { normalize: true })
  let matches = coldComparison.matches
  if (!matches) {
    // Isolate differences introduced by watch startup from changes to full emit.
    await build(patched, baseline)
    await compare("stock full vs patched full", cold, baseline, { normalize: true })
    await compare("patched full vs patched startup", baseline, live)
    await rm(baseline, { recursive: true, force: true })
  }
  await rm(cold, { recursive: true, force: true })
  const startup = await manifest(live, false)
  const seen = new Set()
  let published = join(temp, "published-startup")
  await cp(live, published, { recursive: true })
  let publishedManifest = startup
  await mkdir(dirname(note), { recursive: true })
  const text = (title, tag, alias, body) => `---\ntitle: ${title}\ntags: [${tag}]\naliases: [${alias}]\n---\n${body}\n`
  const initialTag = `${probe}/initial`, initialAlias = `${probe}-alias`
  for (const [label, mutate] of [
    ["create", async () => { await writeFile(note, text(probe, initialTag, initialAlias, "first"), { flag: "wx" }); created = true }],
    ["body edit", () => writeFile(note, text(probe, initialTag, initialAlias, "second"))],
    ["title/tag/alias edit", () => writeFile(note, text(`${probe} updated`, `${probe}/updated`, `${probe}-redirect`, "second"))],
    ["delete", () => rm(note)],
  ]) {
    await mutate()
    const type = label === "create" ? "add" : label === "delete" ? "delete" : "change"
    if (type === "delete") await rm(asset)
    else await writeFile(asset, label, { flag: type === "add" ? "wx" : "w" })
    const start = performance.now()
    const id = watcher.submit([note, asset].map((file) => ({ path: relative(content, file), type })))
    const candidate = join(temp, `published-${id}`)
    const [settled, cloned] = await Promise.allSettled([
      watcher.settle(id, timeout).then(() => {
        console.log(JSON.stringify({ label, localSettleMs: Math.round(performance.now() - start) }))
      }),
      cloneSnapshot(published, candidate, { timeout }),
    ])
    if (settled.status === "rejected") throw settled.reason
    if (cloned.status === "rejected") throw cloned.reason
    applySnapshotDelta(candidate, live, watcher.outputChanges(id))
    const unchanged = await manifest(published, false)
    if (unchanged.size !== publishedManifest.size || [...unchanged].some(([key, hash]) => publishedManifest.get(key) !== hash)) {
      throw new Error("Building a snapshot changed the previous publication")
    }
    await rm(published, { recursive: true, force: true })
    published = candidate
    await rm(fresh, { recursive: true, force: true })
    await build(patched, fresh)
    const result = await compare(`${label}: watch snapshot vs fresh`, candidate, fresh,
      { startup, seen, coldDifferences: coldComparison.differingPaths })
    publishedManifest = result.left
    if (!result.matches) matches = false
  }
  if (!matches) throw new Error("Quartz parity failed; see aggregate results")
} finally {
  await watcher?.close()
  if (created) {
    await rm(note, { force: true })
    await rm(asset, { force: true })
    await rmdir(dirname(note))
  }
  await rm(temp, { recursive: true, force: true })
}

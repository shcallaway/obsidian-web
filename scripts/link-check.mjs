// Checks every internal link, image and embed in a built Quartz site: each URL must resolve
// to a file the same way nginx serves it (exact file, then ".html", then "/index.html").
// Usage: node link-check.mjs <site dir> <report.json>. Writes the full list of broken
// links to the report and prints one JSON summary line. Always exits 0 for broken links
// (a site with a few dead links beats no site); exits 2 on bad usage.
// Fragment links to missing headings are counted, never listed as broken.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join, relative, sep } from "node:path"

const root = process.argv[2]
const reportPath = process.argv[3]
if (!root || !reportPath) {
  console.error("usage: node link-check.mjs <site dir> <report.json>")
  process.exit(2)
}

const isFile = (p) => {
  try {
    return statSync(p).isFile()
  } catch {
    // catch-default: a path that cannot be stat-ed is not a file, which is the answer the caller needs.
    return false
  }
}

function* walk(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) yield* walk(full)
    else yield full
  }
}

function resolve(urlPath) {
  const base = join(root, urlPath)
  for (const candidate of [base, `${base}.html`, join(base, "index.html")]) {
    if (isFile(candidate)) return candidate
  }
  return null
}

const pageUrl = (file) => {
  const rel = relative(root, file).split(sep).join("/")
  if (rel === "index.html") return "/"
  if (rel.endsWith("/index.html")) return `/${rel.slice(0, -"index.html".length)}`
  return `/${rel.slice(0, -".html".length)}`
}

const idsOf = new Map()
const linksOf = new Map()
const attrPattern = /\s(href|src|srcset|poster|data)="([^"]*)"/g
const idPattern = /\s(?:id|name)="([^"]*)"/g
const decodeEntities = (s) =>
  s.replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#x26;/g, "&").replace(/&#39;/g, "'")

for (const file of walk(root)) {
  if (!file.endsWith(".html")) continue
  const html = readFileSync(file, "utf8")
  const url = pageUrl(file)
  const ids = new Set()
  for (const m of html.matchAll(idPattern)) ids.add(decodeEntities(m[1]))
  idsOf.set(url, ids)
  const links = []
  for (const m of html.matchAll(attrPattern)) {
    const value = decodeEntities(m[2]).trim()
    if (m[1] === "srcset") {
      for (const part of value.split(",")) {
        const u = part.trim().split(/\s+/)[0]
        if (u) links.push(u)
      }
    } else if (value) {
      links.push(value)
    }
  }
  linksOf.set(url, links)
}

const external = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i
let checked = 0
const broken = []
let brokenAnchors = 0
for (const [url, links] of linksOf) {
  for (const link of links) {
    if (external.test(link) || link === "#") continue
    checked++
    const resolved = new URL(link, `http://site${url}`)
    let target = url
    if (resolved.pathname !== url || !link.startsWith("#")) {
      let pathname
      try {
        pathname = decodeURIComponent(resolved.pathname)
      } catch {
        // catch-default: a malformed percent-escape is a broken link; it is recorded, not hidden.
        broken.push({ page: url, link })
        continue
      }
      const file = resolve(pathname)
      if (!file) {
        broken.push({ page: url, link })
        continue
      }
      target = file.endsWith(".html") ? pageUrl(file) : null
    }
    if (resolved.hash.length > 1 && target && idsOf.has(target)) {
      const fragment = decodeURIComponent(resolved.hash.slice(1))
      if (!idsOf.get(target).has(fragment) && fragment !== "top") brokenAnchors++
    }
  }
}

const summary = {
  pages: linksOf.size,
  linksChecked: checked,
  brokenLinks: broken.length,
  brokenPages: new Set(broken.map((b) => b.page)).size,
  brokenAnchors,
}
writeFileSync(reportPath, JSON.stringify({ summary, broken }))
console.log(JSON.stringify(summary))

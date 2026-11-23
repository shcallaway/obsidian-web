// Cuts static/contentIndex.json of a built Quartz site down to the fields the page scripts
// read. Quartz writes the full text of every note into each entry, and every page awaits that file before the Explorer fills in. The scripts that
// read it, checked in their dist/ at the pinned Quartz commit:
//   - graph: links (the note graph reads each entry's outgoing links)
//   - explorer: slug and filePath (tree path), title (display name)
//   - prefetch.inline.ts and the 404 page: the keys (slugs)
// `tags` stays because Explorer's filter/map hooks (explorer.data-fns in the layout) receive
// the whole entry. Full-text search is Pagefind's index, not this file. Enabling a plugin
// that reads more means adding its fields to KEEP below.
// Usage: node slim-content-index.mjs <site dir>. Prints one JSON summary line; exits 1 when
// the index is missing, malformed or lost an entry, so the build is not published with it.
import { readFileSync, renameSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const KEEP = ["slug", "filePath", "title", "tags", "links"]

const root = process.argv[2]
if (!root) {
  console.error("usage: node slim-content-index.mjs <site dir>")
  process.exit(2)
}

const file = join(root, "static", "contentIndex.json")
const raw = readFileSync(file, "utf8")
const index = JSON.parse(raw)
const entries = Object.entries(index)
if (entries.length === 0) {
  console.error(`${file} has no entries`)
  process.exit(1)
}

const slim = {}
for (const [key, entry] of entries) {
  if (typeof entry?.title !== "string" || typeof entry?.slug !== "string") {
    console.error(`entry "${key}" has no title or slug`)
    process.exit(1)
  }
  slim[key] = Object.fromEntries(KEEP.filter((field) => field in entry).map((field) => [field, entry[field]]))
}

const out = JSON.stringify(slim)
const tmp = `${file}.tmp`
writeFileSync(tmp, out)
renameSync(tmp, file)
console.log(
  JSON.stringify({
    entries: entries.length,
    bytesBefore: Buffer.byteLength(raw),
    bytesAfter: Buffer.byteLength(out),
  }),
)

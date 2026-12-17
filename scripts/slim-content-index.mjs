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
import { pathToFileURL } from "node:url"

const KEEP = ["slug", "filePath", "title", "tags", "links"]
const indexFile = (root) => join(root, "static", "contentIndex.json")

// Use the same parsed generation for page validation and the viewer index.
export function readContentIndex(root) {
  const raw = readFileSync(indexFile(root), "utf8")
  const entries = Object.entries(JSON.parse(raw))
  if (entries.length === 0) throw new Error("Quartz content index has no entries")
  return { entries, bytesBefore: Buffer.byteLength(raw) }
}

export function writeSlimContentIndex(root, { entries, bytesBefore }) {
  const slim = Object.fromEntries(entries.map(([key, entry]) => {
    if (typeof entry?.title !== "string" || typeof entry?.slug !== "string") {
      throw new Error("Quartz content index entry has no title or slug")
    }
    return [key, Object.fromEntries(KEEP.filter((field) => field in entry).map((field) => [field, entry[field]]))]
  }))
  const out = JSON.stringify(slim)
  const file = indexFile(root)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, out)
  renameSync(tmp, file)
  return { entries: entries.length, bytesBefore, bytesAfter: Buffer.byteLength(out) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2]
  if (!root) {
    console.error("usage: node slim-content-index.mjs <site dir>")
    process.exit(2)
  }
  console.log(JSON.stringify(writeSlimContentIndex(root, readContentIndex(root))))
}

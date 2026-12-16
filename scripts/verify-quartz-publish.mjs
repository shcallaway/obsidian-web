// Operator verification against a disposable, private corpus. Never prints note paths or bodies.
import { spawn } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { dirname, join, resolve } from "node:path"
import { startQuartz } from "./quartz-watch.mjs"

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
const probe = `quartz-parity-${randomUUID()}`
const note = join(content, "Hermes", probe, `${probe}.md`)
const concurrency = "2"
const timeout = 15 * 60_000
process.env.QUARTZ_TRACK_NOTE_DEPENDENCIES = "1"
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
        bytes = bytes.toString().replace(/(aria-controls="explorer-|id="explorer-)\d+(?=")/g, (_, prefix) => `${prefix}0`)
      }
      files.set(file, createHash("sha256").update(bytes).digest("hex"))
    }
  }
  await visit("")
  return files
}

async function compare(label, a, b, normalize = false) {
  const [left, right] = await Promise.all([manifest(a, normalize), manifest(b, normalize)])
  let missing = 0, extra = 0, different = 0
  for (const [path, hash] of left) {
    if (!right.has(path)) missing++
    else if (right.get(path) !== hash) different++
  }
  for (const path of right.keys()) if (!left.has(path)) extra++
  console.log(JSON.stringify({ label, files: left.size, missing, extra, different }))
  if (missing || extra || different) throw new Error(`${label} does not match`)
}

try {
  await build(stock, cold)
  watcher = startQuartz({ cwd: patched, content, output: live, concurrency, profile: true,
    log: () => {}, logProfile: ({ rebuildMs, parseDoneMs, emitters }) => {
      const writes = Object.fromEntries(Object.entries(emitters).map(([name, stats]) => [name, stats.files]))
      console.log(JSON.stringify({ rebuildMs, parseDoneMs, writes }))
    } })
  await watcher.settle(null, timeout)
  await compare("stock full vs patched startup", cold, live, true)
  await mkdir(dirname(note), { recursive: true })
  const text = (title, tag, alias, body) => `---\ntitle: ${title}\ntags: [${tag}]\naliases: [${alias}]\n---\n${body}\n`
  const initialTag = `${probe}/initial`, initialAlias = `${probe}-alias`
  for (const [label, mutate] of [
    ["create", async () => { await writeFile(note, text(probe, initialTag, initialAlias, "first"), { flag: "wx" }); created = true }],
    ["body edit", () => writeFile(note, text(probe, initialTag, initialAlias, "second"))],
    ["title/tag/alias edit", () => writeFile(note, text(`${probe} updated`, `${probe}/updated`, `${probe}-redirect`, "second"))],
    ["delete", () => rm(note)],
  ]) {
    const generation = watcher.generation()
    await mutate()
    const start = performance.now()
    await watcher.settle(generation, timeout)
    console.log(JSON.stringify({ label, localSettleMs: Math.round(performance.now() - start) }))
    await build(patched, fresh)
    await compare(`${label}: watch vs fresh`, live, fresh)
  }
} finally {
  await watcher?.close()
  if (created) {
    await rm(note, { force: true })
    await rmdir(dirname(note))
  }
  await rm(temp, { recursive: true, force: true })
}

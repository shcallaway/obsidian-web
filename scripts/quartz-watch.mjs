// Adapter for the pinned Quartz CLI. Only a settled private output is
// copied into a publish candidate; nginx never reads the watcher's work tree.
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

export function startQuartz({ cwd, content, output, concurrency, profile, log, logProfile }) {
  const child = spawn("node", ["quartz/bootstrap-cli.mjs", "build", "--watch", "-d", content,
    "-o", output, "--concurrency", concurrency, ...(profile ? ["--verbose"] : [])], {
    cwd, stdio: ["ignore", "pipe", "pipe", "ipc"],
    env: { ...process.env, NO_COLOR: "1", OBSIDIAN_WEB_BATCHES: "1" },
  })
  let ready = false
  let completed = 0
  let outputs = []
  let submitted = 0
  let failure
  let rebuild
  const done = new Promise((resolve) => child.once("close", (code) => {
    failure ??= new Error(`Quartz watcher exited (${code})`)
    resolve()
  }))
  child.once("error", (error) => { failure = error })
  child.once("disconnect", () => { failure ??= new Error("Quartz batch channel disconnected") })
  child.on("message", (message) => {
    if (message?.type === "batch-ready") {
      ready = true
      return
    }
    if (message?.id !== submitted || completed === submitted) {
      failure ??= new Error("Unexpected Quartz batch acknowledgment")
      return
    }
    if (message.type === "batch-complete" && Array.isArray(message.outputs) &&
        message.outputs.every((path) => typeof path === "string")) {
      completed = message.id
      outputs = message.outputs
    } else failure ??= new Error(message.error ?? "Unexpected Quartz batch response")
  })
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      // Quartz only reports each file *after* it was emitted. Record
      // offsets rather than calling these exact per-emitter runtimes.
      const emitted = /^\[emit:([^\]]+)\]/.exec(line)
      if (profile && emitted) {
        if (rebuild) {
          const at = Math.round(performance.now() - rebuild.at)
          const emitter = emitted[1]
          const stats = rebuild.emitters.get(emitter) ?? { firstMs: at, lastMs: at, files: 0 }
          stats.lastMs = at
          stats.files++
          rebuild.emitters.set(emitter, stats)
        }
        return // No per-file paths or synchronous writes for the verbose emit trace.
      }
      const dispatcher = /^\[dispatcher-profile\] (\d+) (\d+) (\d+) (\d+) (\d+)$/.exec(line)
      if (dispatcher) {
        if (rebuild) {
          const [noteTrieMs, generateVirtualMs, folderTrieMs, prepareBodiesMs, dependenciesMs] =
            dispatcher.slice(1).map(Number)
          rebuild.dispatcher = { noteTrieMs, generateVirtualMs, folderTrieMs, prepareBodiesMs, dependenciesMs }
        }
        return
      }
      log(line)
      if (line.startsWith("Detected change, rebuilding")) {
        if (profile) rebuild = { at: performance.now(), emitters: new Map() }
      }
      if (rebuild && /^Parsed \d+ Markdown files in /.test(line)) {
        rebuild.parseDoneMs = Math.round(performance.now() - rebuild.at)
      }
      if (line.startsWith("Done rebuilding in")) {
        if (rebuild) {
          logProfile({
            rebuildMs: Math.round(performance.now() - rebuild.at),
            parseDoneMs: rebuild.parseDoneMs,
            dispatcher: rebuild.dispatcher,
            emitters: Object.fromEntries(rebuild.emitters),
          })
          rebuild = undefined
        }
      }
      if (line.includes("Rebuild failed:") || line.includes("doing a hard rebuild")) failure = new Error(line)
    })
  }
  return {
    output,
    failed: () => failure,
    submit(changes) {
      if (failure || !ready || completed !== submitted) throw new Error("Quartz is not ready for a batch")
      const id = ++submitted
      child.send({ type: "rebuild", id, changes }, (error) => { if (error) failure ??= error })
      return id
    },
    complete: (id) => !failure && ready && completed === id,
    outputChanges(id) {
      if (failure || !ready || completed !== id || submitted !== id) {
        throw new Error("Quartz has not completed this batch")
      }
      return outputs
    },
    async settle(id, timeout) {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        if (failure) throw failure
        if (ready && completed === (id ?? 0)) return
        await delay(100)
      }
      throw new Error("Quartz did not acknowledge its build")
    },
    async close() {
      child.kill("SIGTERM")
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000)
      await done
      clearTimeout(kill)
    },
  }
}

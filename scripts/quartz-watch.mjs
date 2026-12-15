// Adapter for the pinned stock Quartz CLI. Only a settled private output is
// copied into a publish candidate; nginx never reads the watcher's work tree.
import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { setTimeout as delay } from "node:timers/promises"

export function startQuartz({ cwd, content, output, concurrency, log }) {
  const child = spawn("node", ["quartz/bootstrap-cli.mjs", "build", "--watch", "-d", content,
    "-o", output, "--concurrency", concurrency], {
    cwd, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1", CHOKIDAR_USEPOLLING: "1", CHOKIDAR_INTERVAL: "1000" },
  })
  let ready = false
  let busy = false
  let completed = 0
  let started = 0
  let changedAt = Date.now()
  let failure
  const done = new Promise((resolve) => child.once("close", (code) => {
    failure ??= new Error(`Quartz watcher exited (${code})`)
    resolve()
  }))
  child.once("error", (error) => { failure = error })
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      log(line)
      if (/^Watching .+ content files .* using polling \(ready\)/.test(line)) ready = true
      if (line.startsWith("Detected change, rebuilding")) {
        busy = true
        started++
      }
      if (line.startsWith("Done rebuilding in")) {
        completed++
        busy = false
      }
      if (line.includes("Rebuild failed:") || line.includes("doing a hard rebuild")) failure = new Error(line)
      if (ready || busy) changedAt = Date.now()
    })
  }
  return {
    output,
    generation: () => completed,
    // Rebuilds that have begun; a batch is live once one that began after it has completed.
    started: () => started,
    failed: () => failure,
    // Settled: no rebuild running and the poller has had time to deliver another batch.
    idle: () => !failure && ready && !busy && completed === started && Date.now() - changedAt >= 2_500,
    async settle(after, timeout, validate = () => true) {
      const deadline = Date.now() + timeout
      while (Date.now() < deadline) {
        if (failure) throw failure
        // Allow both file polling and new-file discovery to deliver a second batch.
        if (ready && !busy && (after === null || completed > after) && Date.now() - changedAt >= 2_500 && validate()) return
        await delay(250)
      }
      throw new Error("Quartz watch did not complete a validated snapshot")
    },
    async close() {
      child.kill("SIGTERM")
      const kill = setTimeout(() => child.kill("SIGKILL"), 5_000)
      await done
      clearTimeout(kill)
    },
  }
}

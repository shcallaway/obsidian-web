import { execFile } from "node:child_process"
import { copyFileSync, lstatSync, mkdirSync, renameSync, rmSync, utimesSync } from "node:fs"
import { dirname, isAbsolute, join, relative, sep } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

// Link only to the immutable published tree, never Quartz's working output.
export async function cloneSnapshot(previous, candidate, { timeout }) {
  await exec("cp", ["-al", "--", previous, candidate], { timeout })
}

export function applySnapshotDelta(candidate, output, paths, { skipIndex = false } = {}) {
  const touched = new Map()
  for (const source of paths) {
    const path = relative(output, source)
    if (!path || path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
      throw new Error("Quartz reported an output outside its build tree")
    }
    if (skipIndex && path === "static/contentIndex.json") continue
    let stat
    try {
      stat = lstatSync(source, { throwIfNoEntry: false })
    } catch (error) {
      if (error.code !== "ENOTDIR") throw error
    }
    if (stat && !stat.isFile() && !stat.isDirectory()) {
      throw new Error("Quartz reported an unsupported output kind")
    }
    touched.set(path, { source, stat })
  }
  // Do not use copyFile on a hardlinked destination: rename new inodes over it.
  for (const [path, { stat }] of touched) {
    if (stat?.isFile()) continue
    const dest = join(candidate, path)
    let old
    try {
      old = lstatSync(dest, { throwIfNoEntry: false })
    } catch (error) {
      if (error.code !== "ENOTDIR") throw error
    }
    if (old && !old.isDirectory()) rmSync(dest)
  }
  // A scratch file outside the web tree is on the same filesystem as candidate.
  const tmp = `${candidate}.new`
  try {
    for (const [path, { source, stat }] of touched) {
      if (!stat?.isFile()) continue
      const dest = join(candidate, path)
      mkdirSync(dirname(dest), { recursive: true })
      copyFileSync(source, tmp)
      utimesSync(tmp, stat.atimeMs / 1000, stat.mtimeMs / 1000)
      renameSync(tmp, dest)
    }
  } finally {
    rmSync(tmp, { force: true })
  }
}

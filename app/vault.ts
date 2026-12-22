// Reads the synced vault into an in-memory index: notes (title, aliases, tags, headings, links),
// assets, the link resolver, backlinks, folders and tags. One note is re-read when it changes.
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  watch,
} from "node:fs";
import type { Dirent, FSWatcher, Stats } from "node:fs";
import { dirname, join, posix } from "node:path";

import { isRecord } from "./guards.ts";
import { extOf } from "./obsidian.ts";
import {
  PARSER_VERSION,
  Snapshot,
  fileSlug,
  parseNote,
} from "./vault-parse.ts";
import type { Asset, LinkRef, Note } from "./vault-parse.ts";

export interface Resolved {
  kind: "note" | "asset" | "none";
  note?: Note | undefined;
  asset?: Asset | undefined;
}

export interface FolderNode {
  path: string;
  name: string;
  folders: Set<string>;
  notes: Note[];
  total: number; // notes in the whole branch
}

export type VaultEvent = {
  kind: "change";
  generation: number;
  reindexMs: number;
  changed: number;
};

export class Vault {
  root: string;
  notes = new Map<string, Note>(); // by path
  assets = new Map<string, Asset>(); // by path
  bySlug = new Map<string, Note>();
  assetBySlug = new Map<string, Asset>();
  aliasToSlug = new Map<string, string>();
  private readonly byPathLower = new Map<string, Note>(); // path without ext, lowercase
  private readonly bySuffix = new Map<string, Note[]>();
  private readonly byBase = new Map<string, Note[]>();
  private readonly assetByPathLower = new Map<string, Asset>();
  private readonly assetByBase = new Map<string, Asset[]>();
  backlinks = new Map<string, Set<string>>(); // target note path -> source note paths
  resolvedLinks = new Map<string, Array<{ ref: LinkRef; to: Resolved }>>();
  unresolved: Array<{ from: string; target: string }> = [];
  folders = new Map<string, FolderNode>();
  tags = new Map<string, Set<string>>(); // tag (incl. parents) -> note paths
  generation = 0;
  structureVersion = 0;
  ready = false;
  indexedAt = 0;
  lastScanAt = 0;
  lastChangeAt = 0;
  parseErrors = 0;
  private readonly listeners = new Set<(e: VaultEvent) => void>();
  private watcher: FSWatcher | null = null;
  private readonly dirty = new Set<string>();
  private dirtyTimer: NodeJS.Timeout | null = null;
  private fullDirty = false;
  private readonly snapshotFile: string | null;
  private readonly cache = new Map<
    string,
    { m: number; s: number; note: Note }
  >();

  constructor(root: string, stateDir: string | null) {
    this.root = root;
    this.snapshotFile =
      stateDir !== null && stateDir !== ""
        ? join(stateDir, "vv-index.json")
        : null;
  }

  onChange(fn: (e: VaultEvent) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private loadSnapshot() {
    if (this.snapshotFile === null || !existsSync(this.snapshotFile)) return;
    try {
      const raw: unknown = JSON.parse(readFileSync(this.snapshotFile, "utf8"));
      if (!isRecord(raw) || raw.v !== PARSER_VERSION) return;
      const parsed = Snapshot.parse(raw);
      for (const e of parsed.notes) this.cache.set(e.note.path, e);
    } catch {
      // A bad snapshot only costs a full read.
    }
  }
  private saveSnapshot() {
    if (this.snapshotFile === null) return;
    try {
      mkdirSync(dirname(this.snapshotFile), { recursive: true });
      const notes = [...this.notes.values()].map((note) => ({
        m: note.mtimeMs,
        s: note.size,
        note,
      }));
      const tmp = `${this.snapshotFile}.tmp`;
      writeFileSync(tmp, JSON.stringify({ v: PARSER_VERSION, notes }));
      renameSync(tmp, this.snapshotFile);
    } catch {
      // Snapshot is an optimisation.
    }
  }

  /** Lists files on disk (path, mtime, size). Only dot-folders (.obsidian, .trash) are skipped. */
  private listFiles(): Map<string, { m: number; s: number }> {
    const out = new Map<string, { m: number; s: number }>();
    const walk = (rel: string) => {
      let entries: Dirent[];
      try {
        entries = readdirSync(join(this.root, rel), { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (e.name.startsWith(".")) continue;
        const p = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          walk(p);
        } else if (e.isFile() || e.isSymbolicLink()) {
          try {
            const st = statSync(join(this.root, p));
            if (st.isFile())
              out.set(p, { m: Math.floor(st.mtimeMs), s: st.size });
          } catch {
            // vanished between readdir and stat
          }
        }
      }
    };
    walk("");
    return out;
  }

  /** Full scan: re-parses only files whose mtime or size changed. Returns how many notes changed. */
  async scan(opts: { yieldEvery?: number } = {}): Promise<number> {
    const t0 = Date.now();
    const files = this.listFiles();
    let changed = 0;
    let n = 0;
    const nextNotes = new Map<string, Note>();
    const nextAssets = new Map<string, Asset>();
    for (const [path, st] of files) {
      if (path.toLowerCase().endsWith(".md")) {
        const prev = this.notes.get(path) ?? this.cache.get(path)?.note;
        if (prev && prev.mtimeMs === st.m && prev.size === st.s) {
          nextNotes.set(path, prev);
        } else {
          nextNotes.set(path, this.readNote(path, st.m, st.s));
          changed++;
          if (opts.yieldEvery !== undefined && ++n % opts.yieldEvery === 0)
            await new Promise<void>((resolve) => {
              setImmediate(resolve);
            });
        }
      } else {
        const ext = extOf(path);
        if (ext === "html" || ext === "htm") continue;
        nextAssets.set(path, {
          path,
          slug: fileSlug(path),
          mtimeMs: st.m,
          size: st.s,
        });
      }
    }
    for (const p of this.notes.keys()) if (!nextNotes.has(p)) changed++;
    for (const p of this.assets.keys()) if (!nextAssets.has(p)) changed++;
    for (const p of nextAssets.keys()) if (!this.assets.has(p)) changed++;
    this.notes = nextNotes;
    this.assets = nextAssets;
    this.rebuild();
    this.lastScanAt = Date.now();
    if (changed > 0) this.lastChangeAt = Date.now();
    if (!this.ready) {
      this.ready = true;
      this.indexedAt = Date.now();
    }
    if (changed > 0) this.emit(Date.now() - t0, changed);
    return changed;
  }

  private readNote(path: string, m: number, s: number): Note {
    try {
      const src = readFileSync(join(this.root, path), "utf8");
      return parseNote(path, src, m, s);
    } catch {
      this.parseErrors++;
      return parseNote(path, "", m, s);
    }
  }

  /** Re-reads only the given paths (watcher hints), then rebuilds the derived maps. */
  private applyPaths(paths: Iterable<string>): number {
    const t0 = Date.now();
    let changed = 0;
    for (const path of paths) {
      if (path.split("/").some((seg) => seg.startsWith("."))) continue;
      let st: Stats | null = null;
      try {
        st = statSync(join(this.root, path));
        if (!st.isFile()) st = null;
      } catch {
        st = null;
      }
      const isMd = path.toLowerCase().endsWith(".md");
      if (!st) {
        if (isMd ? this.notes.delete(path) : this.assets.delete(path))
          changed++;
        continue;
      }
      const m = Math.floor(st.mtimeMs);
      if (isMd) {
        const prev = this.notes.get(path);
        if (prev && prev.mtimeMs === m && prev.size === st.size) continue;
        this.notes.set(path, this.readNote(path, m, st.size));
        changed++;
      } else {
        const ext = extOf(path);
        if (ext === "html" || ext === "htm") continue;
        const prev = this.assets.get(path);
        if (prev && prev.mtimeMs === m && prev.size === st.size) continue;
        this.assets.set(path, {
          path,
          slug: fileSlug(path),
          mtimeMs: m,
          size: st.size,
        });
        changed++;
      }
    }
    if (changed > 0) {
      this.rebuild();
      this.lastChangeAt = Date.now();
      this.emit(Date.now() - t0, changed);
    }
    return changed;
  }

  private emit(reindexMs: number, changed: number) {
    this.generation++;
    const e: VaultEvent = {
      kind: "change",
      generation: this.generation,
      reindexMs,
      changed,
    };
    for (const fn of this.listeners) fn(e);
  }

  /** Watcher: recursive fs.watch hints, debounced; the periodic scan is the source of truth. */
  startWatching(): "watching" | "unavailable" {
    try {
      this.watcher = watch(
        this.root,
        { recursive: true, persistent: false },
        (_ev, filename) => {
          if (filename === null) this.fullDirty = true;
          else this.dirty.add(String(filename).split("\\").join("/"));
          if (this.dirtyTimer !== null) return;
          this.dirtyTimer = setTimeout(() => {
            this.dirtyTimer = null;
            const paths = [...this.dirty];
            this.dirty.clear();
            if (this.fullDirty) {
              this.fullDirty = false;
              this.scan().catch((err: unknown) => {
                console.error("vault rescan failed", err);
              });
            } else {
              this.applyPaths(paths);
            }
          }, 100);
        },
      );
      this.watcher.on("error", () => {
        this.watcher = null;
      });
      return "watching";
    } catch {
      return "unavailable";
    }
  }

  async start(): Promise<void> {
    this.loadSnapshot();
    await this.scan({ yieldEvery: 200 });
    this.saveSnapshot();
    this.cache.clear();
  }

  rescanNow(): Promise<number> {
    return this.scan();
  }

  persist() {
    this.saveSnapshot();
  }

  // ---- derived maps ----

  private rebuild() {
    this.bySlug.clear();
    this.assetBySlug.clear();
    this.aliasToSlug.clear();
    this.byPathLower.clear();
    this.bySuffix.clear();
    this.byBase.clear();
    this.assetByPathLower.clear();
    this.assetByBase.clear();
    this.backlinks.clear();
    this.resolvedLinks.clear();
    this.unresolved = [];
    this.folders.clear();
    this.tags.clear();
    const sorted = [...this.notes.values()].toSorted((a, b) =>
      a.path < b.path ? -1 : 1,
    );
    this.indexNotes(sorted);
    this.indexAssets();
    this.indexAliases(sorted);
    this.indexLinks(sorted);
    this.indexFolders(sorted);
    this.indexTags(sorted);
    this.structureVersion++;
  }

  private indexNotes(sorted: Note[]) {
    for (const n of sorted) {
      if (!this.bySlug.has(n.slug)) this.bySlug.set(n.slug, n);
      const noExt = n.path.slice(0, -3).toLowerCase();
      this.byPathLower.set(noExt, n);
      const segs = noExt.split("/");
      for (let i = 0; i < segs.length; i++) {
        const suffix = segs.slice(i).join("/");
        const list = this.bySuffix.get(suffix);
        if (list) list.push(n);
        else this.bySuffix.set(suffix, [n]);
      }
      const b = segs[segs.length - 1] ?? "";
      const bl = this.byBase.get(b);
      if (bl) bl.push(n);
      else this.byBase.set(b, [n]);
    }
  }

  private indexAssets() {
    for (const a of [...this.assets.values()].toSorted((x, y) =>
      x.path < y.path ? -1 : 1,
    )) {
      if (!this.assetBySlug.has(a.slug)) this.assetBySlug.set(a.slug, a);
      const lower = a.path.toLowerCase();
      this.assetByPathLower.set(lower, a);
      const base = lower.slice(lower.lastIndexOf("/") + 1);
      const l = this.assetByBase.get(base);
      if (l) l.push(a);
      else this.assetByBase.set(base, [a]);
    }
  }

  private indexAliases(sorted: Note[]) {
    // Alias redirect URLs: <note folder>/<alias slug>, unless a real page owns that slug.
    for (const n of sorted) {
      for (const alias of n.aliases) {
        const slug = fileSlug(
          posix.join(
            posix.dirname(n.path) === "." ? "" : posix.dirname(n.path),
            `${alias}.md`,
          ),
        );
        if (!this.bySlug.has(slug) && !this.aliasToSlug.has(slug))
          this.aliasToSlug.set(slug, n.slug);
        // The Quartz site also redirected every alias at the site root; those URLs keep working.
        const rootSlug = fileSlug(`${alias}.md`);
        if (!this.bySlug.has(rootSlug) && !this.aliasToSlug.has(rootSlug))
          this.aliasToSlug.set(rootSlug, n.slug);
      }
    }
  }

  private indexLinks(sorted: Note[]) {
    // Links, backlinks, unresolved.
    for (const n of sorted) {
      const list: Array<{ ref: LinkRef; to: Resolved }> = [];
      for (const ref of n.links) {
        const to = this.resolve(ref.target, n.path, ref.md ?? false);
        list.push({ ref, to });
        if (
          to.kind === "note" &&
          to.note !== undefined &&
          to.note.path !== n.path
        ) {
          const s = this.backlinks.get(to.note.path);
          if (s) s.add(n.path);
          else this.backlinks.set(to.note.path, new Set([n.path]));
        } else if (to.kind === "none") {
          this.unresolved.push({ from: n.path, target: ref.target });
        }
      }
      this.resolvedLinks.set(n.path, list);
    }
  }

  private indexFolders(sorted: Note[]) {
    const folder = (p: string): FolderNode => {
      let f = this.folders.get(p);
      if (f === undefined) {
        f = {
          path: p,
          name: p.slice(p.lastIndexOf("/") + 1),
          folders: new Set(),
          notes: [],
          total: 0,
        };
        this.folders.set(p, f);
        if (p !== "")
          folder(
            p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "",
          ).folders.add(p);
      }
      return f;
    };
    folder("");
    for (const n of sorted) {
      const dir = n.path.includes("/")
        ? n.path.slice(0, n.path.lastIndexOf("/"))
        : "";
      folder(dir).notes.push(n);
      for (let d: string | null = dir; d !== null; d = parentFolder(d))
        folder(d).total++;
    }
    for (const f of this.folders.values())
      f.notes.sort((a, b) => a.title.localeCompare(b.title));
  }

  private indexTags(sorted: Note[]) {
    for (const n of sorted) {
      for (const t of n.tags) {
        const parts = t.split("/");
        for (let i = 1; i <= parts.length; i++) {
          const key = parts.slice(0, i).join("/");
          const s = this.tags.get(key);
          if (s) s.add(n.path);
          else this.tags.set(key, new Set([n.path]));
        }
      }
    }
  }

  // ---- resolver ----

  /** Obsidian's rules: exact path, then path suffix, then name; case-insensitive; nearest folder wins. */
  resolve(rawTarget: string, fromPath: string, markdownLink = false): Resolved {
    let t = rawTarget.trim();
    if (t === "") return { kind: "note", note: this.notes.get(fromPath) };
    t = t.replace(/^\/+/, "");
    const fromDir = fromPath.includes("/")
      ? fromPath.slice(0, fromPath.lastIndexOf("/"))
      : "";
    const ext = extOf(t);
    const hasMd = /\.md$/i.test(t);
    const isNoteName = hasMd || ext === "" || !(ext in KNOWN_FILE_EXT);
    if (markdownLink && !rawTarget.startsWith("/")) {
      const rel = posix.normalize(fromDir ? `${fromDir}/${t}` : t);
      const lower = rel.toLowerCase();
      if (!rel.startsWith("..")) {
        const a = this.assetByPathLower.get(lower);
        if (a) return { kind: "asset", asset: a };
        const n = this.byPathLower.get(lower.replace(/\.md$/, ""));
        if (n) return { kind: "note", note: n };
      }
    }
    if (!isNoteName || (ext !== "" && !hasMd && ext in KNOWN_FILE_EXT)) {
      const lower = t.toLowerCase();
      const a = this.assetByPathLower.get(lower);
      if (a) return { kind: "asset", asset: a };
      const base = lower.slice(lower.lastIndexOf("/") + 1);
      const cands = (this.assetByBase.get(base) ?? []).filter(
        (x) =>
          !lower.includes("/") || x.path.toLowerCase().endsWith(`/${lower}`),
      );
      const pick = pickNearest(cands, fromDir);
      if (pick) return { kind: "asset", asset: pick };
      if (ext !== "" && !hasMd && ext in KNOWN_FILE_EXT)
        return { kind: "none" };
    }
    const lower = t.replace(/\.md$/i, "").toLowerCase();
    const exact = this.byPathLower.get(lower);
    if (exact) return { kind: "note", note: exact };
    const cands = lower.includes("/")
      ? this.bySuffix.get(lower)
      : this.byBase.get(lower);
    const pick =
      cands !== undefined && cands.length > 0
        ? pickNearest(cands, fromDir)
        : undefined;
    if (pick) return { kind: "note", note: pick };
    return { kind: "none" };
  }

  /** Notes whose title or alias differs by case/punctuation: "did you mean" for the 404 page. */
  similar(name: string, limit = 5): Note[] {
    const q = norm(name);
    if (q === "") return [];
    const scored: Array<{ n: Note; s: number }> = [];
    for (const n of this.notes.values()) {
      const cands = [n.title, ...n.aliases];
      let best = 0;
      for (const c of cands) {
        const x = norm(c);
        if (x === q) best = Math.max(best, 100);
        else if (x.includes(q) || q.includes(x))
          best = Math.max(
            best,
            60 - Math.min(40, Math.abs(x.length - q.length)),
          );
        else best = Math.max(best, overlap(x, q) * 50);
      }
      if (best > 30) scored.push({ n, s: best });
    }
    return scored
      .toSorted((a, b) => b.s - a.s)
      .slice(0, limit)
      .map((x) => x.n);
  }

  recent(limit: number): Note[] {
    const list = [...this.notes.values()];
    list.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return list.slice(0, limit);
  }

  noteByUrlSlug(slug: string): Note | undefined {
    return this.bySlug.get(slug);
  }
}

function parentFolder(d: string): string | null {
  if (d === "") return null;
  return d.includes("/") ? d.slice(0, d.lastIndexOf("/")) : "";
}

const KNOWN_FILE_EXT: Record<string, true> = Object.fromEntries(
  [
    "png",
    "jpg",
    "jpeg",
    "gif",
    "svg",
    "webp",
    "avif",
    "bmp",
    "ico",
    "pdf",
    "mp3",
    "wav",
    "m4a",
    "ogg",
    "flac",
    "3gp",
    "mp4",
    "webm",
    "ogv",
    "mov",
    "mkv",
    "canvas",
    "base",
    "csv",
    "json",
    "txt",
    "zip",
    "docx",
    "xlsx",
    "pptx",
  ].map((e) => [e, true as const]),
);

function pickNearest<T extends { path: string }>(
  cands: T[],
  fromDir: string,
): T | undefined {
  if (cands.length === 0) return undefined;
  if (cands.length === 1) return cands[0];
  const score = (c: T) => {
    const dir = c.path.includes("/")
      ? c.path.slice(0, c.path.lastIndexOf("/"))
      : "";
    if (dir === fromDir) return -1000;
    // shared leading folders, then shorter path
    const a = fromDir.split("/");
    const b = dir.split("/");
    let i = 0;
    while (i < a.length && i < b.length && a[i] === b[i]) i++;
    return -i * 10 + c.path.split("/").length;
  };
  return cands.toSorted(
    (x, y) => score(x) - score(y) || (x.path < y.path ? -1 : 1),
  )[0];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
function overlap(a: string, b: string): number {
  const A = new Set(a.split(" "));
  const B = b.split(" ");
  const hit = B.filter((w) => A.has(w)).length;
  return B.length > 0 ? hit / Math.max(A.size, B.length) : 0;
}

// Built-in full-text search: an in-process MiniSearch index over the notes, so the viewer needs no
// external search service. It is kept current from the vault's change events (the file watcher):
// only notes whose mtime or size changed are re-read. Typo tolerance, prefix matching, folder and
// tag filters, and snippets cut around the matched words. Logs never carry note text.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import MiniSearch from "minisearch";

import { errorMessage, log } from "./log.ts";
import type { Note } from "./vault-parse.ts";
import type { Vault } from "./vault.ts";

export interface SearchFilters {
  folder?: string;
  tags?: string[];
  type?: string;
  modifiedAfter?: string;
}
export interface SearchHit {
  path: string;
  snippet: string;
  score: number;
}

interface Doc {
  id: string;
  title: string;
  aliases: string;
  tags: string;
  headings: string;
  body: string;
}

/** Markdown to plain words: frontmatter, code fences, link and embed syntax, emphasis marks removed. */
function plainText(src: string): string {
  let s = src.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
  s = s.replace(/```[^\n]*\n([\s\S]*?)```/g, " $1 ");
  s = s.replace(/%%[\s\S]*?%%/g, " ");
  s = s.replace(/!\[\[[^\]]*\]\]/g, " ");
  s = s.replace(/\[\[([^\]|#]*)(?:#[^\]|]*)?\|([^\]]*)\]\]/g, "$2");
  s = s.replace(/\[\[([^\]#|]*)#\^?([^\]|]*)\]\]/g, "$1 $2");
  s = s.replace(/\[\[([^\]]*)\]\]/g, "$1");
  s = s.replace(/==([^=\n]+)==/g, "$1");
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  s = s.replace(/\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/<[^>]+>/g, " ");
  s = s.replace(/^\s{0,3}(?:#{1,6}|>+|[-*+]|\d+\.)\s+/gm, "");
  s = s.replace(/[*_~`|]+/g, " ");
  return s.replace(/\s+/g, " ").trim();
}

const FIELDS = ["title", "aliases", "tags", "headings", "body"] as const;
const mkIndex = () =>
  new MiniSearch<Doc>({
    fields: [...FIELDS],
    searchOptions: {
      boost: { title: 4, aliases: 3, tags: 2, headings: 2 },
      prefix: true,
      fuzzy: 0.2,
      combineWith: "AND",
    },
  });

const dirOf = (p: string) =>
  p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";

export class SearchIndex {
  private readonly index = mkIndex();
  private readonly seen = new Map<string, { m: number; s: number }>();
  private readonly meta = new Map<
    string,
    { folder: string; tags: string[]; type: string; modified: number }
  >();
  private readonly texts = new Map<string, string>();
  private running = false;
  private requested = 0;
  ready = false;

  get size(): number {
    return this.seen.size;
  }

  /** Brings the index in line with the vault. Calls made while a pass runs are folded into one more pass. */
  async sync(vault: Vault): Promise<void> {
    this.requested++;
    if (this.running) return;
    this.running = true;
    const t0 = Date.now();
    let updated = 0;
    try {
      for (let seen = -1; seen !== this.requested;) {
        seen = this.requested;
        updated += await this.pass(vault);
      }
      this.ready = true;
      if (updated > 0)
        log("info", "search_index", {
          docs: this.seen.size,
          updated,
          ms: Date.now() - t0,
        });
    } catch (e) {
      log("error", "search_index_failed", { message: errorMessage(e) });
    } finally {
      this.running = false;
    }
  }

  private async pass(vault: Vault): Promise<number> {
    let updated = 0;
    for (const path of this.seen.keys()) {
      if (!vault.notes.has(path)) {
        this.drop(path);
        updated++;
      }
    }
    let n = 0;
    for (const note of vault.notes.values()) {
      const prev = this.seen.get(note.path);
      if (prev?.m === note.mtimeMs && prev.s === note.size) continue;
      this.drop(note.path);
      this.add(vault, note);
      updated++;
      if (++n % 100 === 0)
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
    }
    return updated;
  }

  private drop(path: string) {
    if (!this.seen.has(path)) return;
    this.index.discard(path);
    this.seen.delete(path);
    this.texts.delete(path);
    this.meta.delete(path);
  }

  private add(vault: Vault, note: Note) {
    let text = "";
    try {
      text = plainText(readFileSync(join(vault.root, note.path), "utf8"));
    } catch {
      // Unreadable now: index the metadata only.
    }
    this.texts.set(note.path, text);
    this.seen.set(note.path, { m: note.mtimeMs, s: note.size });
    this.meta.set(note.path, {
      folder: dirOf(note.path).toLowerCase(),
      tags: note.tags.map((t) => t.toLowerCase()),
      type: note.type.toLowerCase(),
      modified: note.modified ?? note.mtimeMs,
    });
    this.index.add({
      id: note.path,
      title: note.title,
      aliases: note.aliases.join(" "),
      tags: note.tags.join(" ").replaceAll("/", " "),
      headings: note.headings.map((h) => h.text).join(" "),
      body: text,
    });
  }

  search(query: string, filters: SearchFilters, limit = 8): SearchHit[] {
    const folder = (filters.folder ?? "")
      .replace(/^\/+|\/+$/g, "")
      .toLowerCase();
    const wantTags = (filters.tags ?? []).map((t) =>
      t.replace(/^#/, "").toLowerCase(),
    );
    const type = (filters.type ?? "").toLowerCase();
    const after =
      filters.modifiedAfter !== undefined && filters.modifiedAfter !== ""
        ? Date.parse(filters.modifiedAfter)
        : 0;
    const hits = this.index.search(query, {
      filter: (r) => {
        const m = this.meta.get(String(r.id));
        if (m === undefined) return false;
        if (
          folder !== "" &&
          m.folder !== folder &&
          !m.folder.startsWith(`${folder}/`)
        )
          return false;
        for (const t of wantTags)
          if (!m.tags.some((x) => x === t || x.startsWith(`${t}/`)))
            return false;
        if (type !== "" && m.type !== type) return false;
        return !(after > 0 && m.modified < after);
      },
    });
    return hits.slice(0, limit).map((h) => ({
      path: String(h.id),
      score: h.score,
      snippet: snippetFor(this.texts.get(String(h.id)) ?? "", h.terms),
    }));
  }
}

/** About 280 characters around the first place a matched term appears; the start of the note if none. */
function snippetFor(text: string, terms: string[]): string {
  if (text === "") return "";
  const lower = text.toLowerCase();
  let at = -1;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) at = i;
  }
  if (at < 0) return text.slice(0, 280);
  const start = Math.max(0, at - 100);
  const cut = text.slice(start, start + 280);
  return `${start > 0 ? "…" : ""}${cut}${start + 280 < text.length ? "…" : ""}`;
}

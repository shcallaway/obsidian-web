// Passage search for the palette and the search page, mapped to vault notes. The built-in index answers
// by default; vault-cortex answers instead when it is configured, and the built-in index takes over
// whenever vault-cortex fails.
import { cortexConfigured, passageSearch } from "./cortex.ts";
import { log } from "./log.ts";
import type { SearchRow } from "./pages.ts";
import { SearchIndex } from "./search.ts";
import type { SearchFilters } from "./search.ts";
import { urlOf } from "./vault-parse.ts";
import type { Vault } from "./vault.ts";

export const builtinSearch = new SearchIndex();

const HIDDEN = (p: string) => p.split("/").some((s) => s.startsWith("."));

/** The palette types lower-case filters; the engines match folder and type with their real spelling. */
function realFolder(vault: Vault, want: string): string | undefined {
  if (want === "") return undefined;
  const w = want.toLowerCase();
  for (const f of vault.folders.values())
    if (f.path.toLowerCase() === w || f.name.toLowerCase() === w) return f.path;
  return want;
}
function realType(vault: Vault, want: string): string | undefined {
  if (want === "") return undefined;
  const w = want.toLowerCase();
  for (const n of vault.notes.values())
    if (n.type !== "" && n.type.toLowerCase() === w) return n.type;
  return want;
}
function filtersOf(vault: Vault, params: URLSearchParams): SearchFilters {
  const filters: SearchFilters = {};
  const folder = realFolder(vault, params.get("folder") ?? "");
  if (folder !== undefined) filters.folder = folder;
  const tag = params.get("tag") ?? "";
  if (tag !== "") filters.tags = tag.split(",").filter((t) => t !== "");
  const type = realType(vault, params.get("type") ?? "");
  if (type !== undefined) filters.type = type;
  const since = Number(params.get("since") ?? "0");
  if (since > 0)
    filters.modifiedAfter = new Date(since).toISOString().slice(0, 10);
  return filters;
}

interface Found {
  results: Array<{ path: string; snippet: string }>;
  mode: string;
  ms: number;
  error?: string;
}
async function find(
  q: string,
  filters: SearchFilters,
  limit: number,
): Promise<Found> {
  if (cortexConfigured()) {
    const res = await passageSearch(q, filters, limit);
    if (res.error === undefined) return res;
  }
  if (!builtinSearch.ready)
    return {
      results: [],
      mode: "none",
      ms: 0,
      error: "Search is still indexing the vault.",
    };
  const t0 = performance.now();
  return {
    results: builtinSearch.search(q, filters, limit),
    mode: "builtin",
    ms: Math.round(performance.now() - t0),
  };
}

export async function runPassages(
  vault: Vault,
  q: string,
  params: URLSearchParams,
): Promise<{ rows: SearchRow[]; error?: string; ms: number }> {
  const res = await find(q, filtersOf(vault, params), 14);
  const rows: SearchRow[] = [];
  for (const r of res.results) {
    if (HIDDEN(r.path)) continue;
    const note = vault.notes.get(r.path);
    if (!note) continue;
    rows.push({
      title: note.title,
      url: urlOf(note.slug),
      path: note.path,
      snippet: r.snippet.replace(/\s+/g, " ").trim().slice(0, 320),
    });
    if (rows.length >= 8) break;
  }
  log("info", "search_passages", {
    ms: res.ms,
    results: rows.length,
    mode: res.mode,
    error: res.error !== undefined && res.error !== "" ? true : undefined,
  });
  return {
    rows,
    ms: res.ms,
    ...(res.error === undefined ? {} : { error: res.error }),
  };
}

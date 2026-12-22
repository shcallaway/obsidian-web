// Passage search for the palette and the search page: vault-cortex results mapped to vault notes.
import { passageSearch } from "./cortex.ts";
import type { SearchFilters } from "./cortex.ts";
import { log } from "./log.ts";
import type { SearchRow } from "./pages.ts";
import { urlOf } from "./vault-parse.ts";
import type { Vault } from "./vault.ts";

const HIDDEN = (p: string) => p.split("/").some((s) => s.startsWith("."));

export async function runPassages(
  vault: Vault,
  q: string,
  params: URLSearchParams,
): Promise<{ rows: SearchRow[]; error?: string; ms: number }> {
  const since = Number(params.get("since") ?? "0");
  const tag = params.get("tag");
  // The palette types lower-case filters; vault-cortex matches folder and type with their real spelling.
  const wantFolder = (params.get("folder") ?? "").toLowerCase();
  let folder: string | undefined;
  if (wantFolder !== "") {
    for (const f of vault.folders.values()) {
      if (
        f.path.toLowerCase() === wantFolder ||
        f.name.toLowerCase() === wantFolder
      ) {
        folder = f.path;
        break;
      }
    }
    folder ??= params.get("folder") ?? undefined;
  }
  const wantType = (params.get("type") ?? "").toLowerCase();
  let type: string | undefined;
  if (wantType !== "") {
    for (const n of vault.notes.values()) {
      if (n.type !== "" && n.type.toLowerCase() === wantType) {
        type = n.type;
        break;
      }
    }
    type ??= params.get("type") ?? undefined;
  }
  const filters: SearchFilters = {};
  if (folder !== undefined) filters.folder = folder;
  if (tag !== null && tag !== "")
    filters.tags = tag.split(",").filter((t) => t !== "");
  if (type !== undefined) filters.type = type;
  if (since > 0)
    filters.modifiedAfter = new Date(since).toISOString().slice(0, 10);
  const res = await passageSearch(q, filters, 14);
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

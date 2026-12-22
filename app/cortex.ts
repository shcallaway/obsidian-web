// Passage and meaning search through vault-cortex's `vault_search` (MCP over Railway's private
// network). The token comes from a Railway variable reference and is used for this one call only:
// it never reaches a page, a log line or an error message.

export interface Passage {
  path: string;
  title: string;
  snippet: string;
  score: number;
  tags: string[];
  type: string | null;
  modified?: string;
}
export interface SearchFilters {
  folder?: string;
  tags?: string[];
  type?: string;
  modifiedAfter?: string;
}
export interface PassageResult {
  results: Passage[];
  mode: string;
  ms: number;
  error?: string;
}

const URL_BASE = () => process.env.VAULT_CORTEX_URL ?? "";
const TOKEN = () => process.env.VAULT_CORTEX_TOKEN ?? "";

let session: { id: string | null; at: number } | null = null;
let initializing: Promise<void> | null = null;

export const cortexConfigured = (): boolean =>
  URL_BASE() !== "" && TOKEN() !== "";

async function rpc(
  body: unknown,
  withSession = true,
  signal?: AbortSignal,
): Promise<{ json: any; headers: Headers }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${TOKEN()}`,
  };
  if (withSession && session?.id) headers["mcp-session-id"] = session.id;
  const res = await fetch(new URL("/mcp", URL_BASE()), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal,
  });
  if (res.status === 404 || res.status === 400)
    throw Object.assign(new Error("session"), { stale: true });
  if (!res.ok) throw new Error(`vault-cortex HTTP ${res.status}`);
  const text = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let json: any = null;
  if (ct.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (line.startsWith("data:")) {
        try {
          const j = JSON.parse(line.slice(5).trim());
          if (j.id !== undefined || j.result || j.error) json = j;
        } catch {
          // keep scanning
        }
      }
    }
  } else if (text) {
    json = JSON.parse(text);
  }
  return { json, headers: res.headers };
}

async function initialize(): Promise<void> {
  session = { id: null, at: Date.now() };
  const { headers, json } = await rpc(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "obsidian-web", version: "1" },
      },
    },
    false,
  );
  if (json?.error) throw new Error("vault-cortex initialize failed");
  session = { id: headers.get("mcp-session-id"), at: Date.now() };
  await rpc({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(
    () => undefined,
  );
}

async function ensureSession() {
  if (session) return;
  initializing ??= initialize().finally(() => {
    initializing = null;
  });
  await initializing;
}

export async function passageSearch(
  query: string,
  filters: SearchFilters,
  limit = 12,
): Promise<PassageResult> {
  const t0 = performance.now();
  if (!cortexConfigured())
    return {
      results: [],
      mode: "none",
      ms: 0,
      error: "Full-text search is not configured.",
    };
  const f: Record<string, unknown> = {};
  if (filters.folder) f.folder = filters.folder;
  if (filters.tags?.length) f.tags = filters.tags;
  if (filters.type) f.type = filters.type;
  if (filters.modifiedAfter) f.modified = { after: filters.modifiedAfter };
  const args = {
    query,
    limit,
    ...(Object.keys(f).length ? { filters: f } : {}),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensureSession();
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 8000);
      const { json } = await rpc(
        {
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: { name: "vault_search", arguments: args },
        },
        true,
        ctrl.signal,
      ).finally(() => clearTimeout(timer));
      if (json?.error) throw new Error("vault-cortex error");
      const textOut: string = json?.result?.content?.[0]?.text ?? "";
      if (json?.result?.isError)
        throw new Error("vault-cortex rejected the search");
      const parsed = JSON.parse(textOut);
      const results: Passage[] = (parsed.results ?? []).map((r: any) => ({
        path: String(r.path ?? ""),
        title: String(r.title ?? ""),
        snippet: String(r.snippet ?? ""),
        score: Number(r.score ?? 0),
        tags: Array.isArray(r.tags) ? r.tags : [],
        type: r.type ?? null,
        modified: r.modified,
      }));
      return {
        results,
        mode: String(parsed.search_mode ?? ""),
        ms: Math.round(performance.now() - t0),
      };
    } catch (e) {
      const stale = (e as { stale?: boolean }).stale;
      if (stale && attempt === 0) {
        session = null;
        continue;
      }
      return {
        results: [],
        mode: "none",
        ms: Math.round(performance.now() - t0),
        error: "Full-text search is unavailable right now.",
      };
    }
  }
  return {
    results: [],
    mode: "none",
    ms: Math.round(performance.now() - t0),
    error: "Full-text search is unavailable right now.",
  };
}

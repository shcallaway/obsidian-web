// Optional search adapter: passage and meaning search through vault-cortex's `vault_search` (MCP).
// Turned on by VAULT_CORTEX_URL and VAULT_CORTEX_TOKEN; without them the built-in index (search.ts)
// answers. The adapter was written for an MCP server on a private network. The token comes from a Railway variable reference and is used for this one call only:
// it never reaches a page, a log line or an error message.

import { z } from "zod";

import type { SearchFilters } from "./search.ts";

interface Passage {
  path: string;
  title: string;
  snippet: string;
  score: number;
  tags: string[];
  type: string | null;
  modified?: string;
}
interface PassageResult {
  results: Passage[];
  mode: string;
  ms: number;
  error?: string;
}

const URL_BASE = () => process.env.VAULT_CORTEX_URL ?? "";
const TOKEN = () => process.env.VAULT_CORTEX_TOKEN ?? "";

const RpcMessage = z.object({
  id: z.unknown().optional(),
  result: z
    .object({
      isError: z.boolean().optional(),
      content: z.array(z.object({ text: z.string().optional() })).optional(),
    })
    .optional(),
  error: z.unknown().optional(),
});
type RpcMessage = z.infer<typeof RpcMessage>;

const RawPassage = z.object({
  path: z.unknown().optional(),
  title: z.unknown().optional(),
  snippet: z.unknown().optional(),
  score: z.unknown().optional(),
  tags: z.unknown().optional(),
  type: z.unknown().optional(),
  modified: z.string().optional(),
});
const SearchPayload = z.object({
  results: z.array(RawPassage).optional(),
  search_mode: z.unknown().optional(),
});

class StaleSession extends Error {
  constructor() {
    super("session");
  }
}

const nonEmpty = (v: string | undefined): v is string =>
  v !== undefined && v !== "";

const textOf = (v: unknown): string =>
  typeof v === "string" || typeof v === "number" ? String(v) : "";

let session: { id: string | null; at: number } | null = null;
let initializing: Promise<void> | null = null;

export const cortexConfigured = (): boolean =>
  URL_BASE() !== "" && TOKEN() !== "";

async function rpc(
  body: unknown,
  withSession = true,
  signal?: AbortSignal,
): Promise<{ json: RpcMessage | null; headers: Headers }> {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    authorization: `Bearer ${TOKEN()}`,
  };
  if (withSession && session?.id !== undefined && session.id !== null)
    headers["mcp-session-id"] = session.id;
  const res = await fetch(new URL("/mcp", URL_BASE()), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (res.status === 404 || res.status === 400) throw new StaleSession();
  if (!res.ok) throw new Error(`vault-cortex HTTP ${res.status}`);
  const text = await res.text();
  const ct = res.headers.get("content-type") ?? "";
  let json: RpcMessage | null = null;
  if (ct.includes("text/event-stream")) {
    for (const line of text.split("\n")) {
      if (line.startsWith("data:")) {
        try {
          const j = RpcMessage.parse(JSON.parse(line.slice(5).trim()));
          if (
            j.id !== undefined ||
            j.result !== undefined ||
            j.error !== undefined
          )
            json = j;
        } catch {
          // keep scanning
        }
      }
    }
  } else if (text) {
    json = RpcMessage.parse(JSON.parse(text));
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
  if (json?.error !== undefined)
    throw new Error("vault-cortex initialize failed");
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
  if (nonEmpty(filters.folder)) f.folder = filters.folder;
  if (filters.tags !== undefined && filters.tags.length > 0)
    f.tags = filters.tags;
  if (nonEmpty(filters.type)) f.type = filters.type;
  if (nonEmpty(filters.modifiedAfter))
    f.modified = { after: filters.modifiedAfter };
  const args = {
    query,
    limit,
    ...(Object.keys(f).length ? { filters: f } : {}),
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await ensureSession();
      const ctrl = new AbortController();
      const timer = setTimeout(() => {
        ctrl.abort();
      }, 8000);
      const { json } = await rpc(
        {
          jsonrpc: "2.0",
          id: Date.now(),
          method: "tools/call",
          params: { name: "vault_search", arguments: args },
        },
        true,
        ctrl.signal,
      ).finally(() => {
        clearTimeout(timer);
      });
      if (json?.error !== undefined) throw new Error("vault-cortex error");
      const textOut = json?.result?.content?.[0]?.text ?? "";
      if (json?.result?.isError === true)
        throw new Error("vault-cortex rejected the search");
      const parsed = SearchPayload.parse(JSON.parse(textOut));
      const results: Passage[] = (parsed.results ?? []).map((r) => ({
        path: textOf(r.path),
        title: textOf(r.title),
        snippet: textOf(r.snippet),
        score: Number(r.score ?? 0),
        tags: Array.isArray(r.tags) ? r.tags.map(textOf) : [],
        type: typeof r.type === "string" ? r.type : null,
        ...(r.modified === undefined ? {} : { modified: r.modified }),
      }));
      return {
        results,
        mode: textOf(parsed.search_mode),
        ms: Math.round(performance.now() - t0),
      };
    } catch (e) {
      if (e instanceof StaleSession && attempt === 0) {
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

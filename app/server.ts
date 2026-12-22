// The vault viewer: a small server-rendered app over the synced vault. No build step: every page is
// rendered from the in-memory index when it is asked for, so an edit is visible as soon as the
// file watcher has re-read the note. Logs carry counts and timings only, never note paths or titles.
import { createHash } from "node:crypto";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";

import { serve } from "@hono/node-server";
import { slugTag } from "@quartz-community/utils";
import { Hono } from "hono";
import { compress } from "hono/compress";
import { streamSSE } from "hono/streaming";

import { cortexConfigured, passageSearch } from "./cortex.ts";
import { initRenderer } from "./markdown.ts";
import {
  folderPage,
  folderUrl,
  homePage,
  indexingPage,
  notFoundPage,
  notePage,
  searchPage,
  tagPage,
  tagsIndexPage,
  errorPage,
  layout,
} from "./pages.ts";
import type { SearchRow } from "./pages.ts";
import { hashPath, urlOf } from "./vault-parse.ts";
import { Vault } from "./vault.ts";
import type { FolderNode } from "./vault.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, "..");
const DATA = process.env.DATA_DIR ?? "/data";
const VAULT_DIR = process.env.VAULT_DIR ?? `${DATA}/vault`;
const STATE_DIR = process.env.STATE_DIR ?? `${DATA}/state`;
const PORT = Number(process.env.APP_PORT ?? "8080");
const SETUP_PORT = Number(process.env.SETUP_PORT ?? "8081");
const STARTED_AT = Date.now();

const nowIso = () => new Date().toISOString();
export const log = (
  level: string,
  event: string,
  extra: Record<string, unknown> = {},
) =>
  console.log(
    JSON.stringify({
      time: nowIso(),
      level,
      service: "obsidian-web-app",
      event,
      ...extra,
    }),
  );

// ---- static assets, read once; the version in the URL makes them immutable ----
const files: Record<string, { body: Buffer; type: string }> = {};
function loadStatic() {
  const add = (url: string, path: string, type: string) => {
    files[url] = { body: readFileSync(path), type };
  };
  add("/_/app.css", join(HERE, "styles/app.css"), "text/css; charset=utf-8");
  add("/_/gui.css", join(HERE, "styles/gui.css"), "text/css; charset=utf-8");
  for (const f of ["app.js", "match.js", "theme.js"])
    add(`/_/${f}`, join(HERE, "static", f), "text/javascript; charset=utf-8");
  const h = createHash("sha256");
  for (const k of Object.keys(files).sort()) h.update(k).update(files[k]!.body);
  process.env.ASSET_VERSION = h.digest("hex").slice(0, 10);
}
const FONT_DIRS: Record<string, string> = {
  "inter-latin-wght-normal.woff2": "@fontsource-variable/inter/files",
  "inter-latin-ext-wght-normal.woff2": "@fontsource-variable/inter/files",
  "jetbrains-mono-latin-400-normal.woff2": "@fontsource/jetbrains-mono/files",
  "jetbrains-mono-latin-500-normal.woff2": "@fontsource/jetbrains-mono/files",
};

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  bmp: "image/bmp",
  ico: "image/x-icon",
  svg: "image/svg+xml",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  ogg: "audio/ogg",
  flac: "audio/flac",
  "3gp": "video/3gpp",
  mp4: "video/mp4",
  webm: "video/webm",
  ogv: "video/ogg",
  mov: "video/quicktime",
  mkv: "video/x-matroska",
  txt: "text/plain; charset=utf-8",
  json: "application/json",
  csv: "text/csv; charset=utf-8",
};

const vault = new Vault(VAULT_DIR, STATE_DIR);
let watchMode: "watching" | "unavailable" | "off" = "off";
let lastError: string | null = null;

const readLastSync = (): number | null => {
  try {
    const s = Number(readFileSync(join(STATE_DIR, "last-sync"), "utf8").trim());
    return Number.isFinite(s) && s > 0 ? s : null;
  } catch {
    return null;
  }
};

function state(): string {
  if (!existsSync(join(STATE_DIR, "configured"))) return "awaiting-setup";
  if (!readLastSync() && !vault.ready) return "waiting-for-first-sync";
  if (!vault.ready || vault.notes.size === 0) return "waiting-for-first-sync";
  return "serving";
}

// ---- request stats, one line a minute ----
const reqStats = {
  n: 0,
  errors: 0,
  ms: [] as number[],
  render: [] as number[],
};
function pct(a: number[], p: number): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return (
    Math.round(
      s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]! * 10,
    ) / 10
  );
}
setInterval(() => {
  if (reqStats.n === 0) return;
  log("info", "stats", {
    requests: reqStats.n,
    errors: reqStats.errors,
    p50Ms: pct(reqStats.ms, 50),
    p95Ms: pct(reqStats.ms, 95),
    renderP95Ms: pct(reqStats.render, 95),
    notes: vault.notes.size,
    generation: vault.generation,
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
  });
  reqStats.n = 0;
  reqStats.errors = 0;
  reqStats.ms = [];
  reqStats.render = [];
}, 60_000).unref();

// ---- lookup helpers (rebuilt when the vault structure changes) ----
let lookupVersion = -1;
let folderBySlug = new Map<string, FolderNode>();
let tagBySlug = new Map<string, string>();
function ensureLookups() {
  if (lookupVersion === vault.structureVersion) return;
  folderBySlug = new Map();
  for (const f of vault.folders.values())
    if (f.path !== "")
      folderBySlug.set(
        folderUrl(f.path)
          .slice(1, -1)
          .split("/")
          .map(decodeURIComponent)
          .join("/"),
        f,
      );
  tagBySlug = new Map();
  for (const t of vault.tags.keys()) tagBySlug.set(slugTag(t), t);
  lookupVersion = vault.structureVersion;
}

const app = new Hono();

const CSP =
  "default-src 'self'; img-src 'self' data: https:; media-src 'self'; frame-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";

app.use("*", async (c, next) => {
  const t0 = performance.now();
  await next();
  c.header("X-Robots-Tag", "noindex, nofollow");
  c.header("Referrer-Policy", "no-referrer");
  c.header("X-Content-Type-Options", "nosniff");
  if (!c.res.headers.has("Content-Security-Policy"))
    c.header("Content-Security-Policy", CSP);
  const ms = performance.now() - t0;
  const p = c.req.path;
  if (!p.startsWith("/_/events") && p !== "/livez" && p !== "/health") {
    reqStats.n++;
    reqStats.ms.push(ms);
    if (c.res.status >= 500) reqStats.errors++;
    if (ms > 500)
      log("warn", "slow_request", {
        status: c.res.status,
        ms: Math.round(ms),
        kind: p.startsWith("/_/") ? "api" : "page",
      });
  }
});
app.use("*", async (c, next) => {
  if (c.req.path === "/_/events") return next();
  return compress()(c, next);
});

app.get("/livez", (c) => c.text("ok\n"));
app.get("/health", (c) =>
  vault.ready && vault.notes.size > 0
    ? c.text("ok\n")
    : c.text("no index yet\n", 503),
);

app.get("/status.json", (c) => {
  const last = readLastSync();
  c.header("Cache-Control", "no-store");
  return c.json({
    state: state(),
    lastCheckedAt: vault.lastScanAt
      ? new Date(vault.lastScanAt).toISOString()
      : null,
    lastSyncAt: last ? new Date(last * 1000).toISOString() : null,
    now: nowIso(),
    app: "vault-viewer",
    build: {
      mode: "live",
      notes: vault.notes.size,
      assets: vault.assets.size,
      generation: vault.generation,
      indexedAt: vault.indexedAt
        ? new Date(vault.indexedAt).toISOString()
        : null,
      lastChangeAt: vault.lastChangeAt
        ? new Date(vault.lastChangeAt).toISOString()
        : null,
      watch: watchMode,
      ready: vault.ready,
    },
    links: { unresolved: vault.unresolved.length },
    search: { passages: cortexConfigured() ? "configured" : "off" },
    uptimeSeconds: Math.round((Date.now() - STARTED_AT) / 1000),
    lastError,
  });
});

app.get("/broken-links.json", (c) => {
  const by = new Map<string, string[]>();
  for (const u of vault.unresolved) {
    const n = vault.notes.get(u.from);
    if (!n) continue;
    const page = urlOf(n.slug);
    const list = by.get(page) ?? [];
    list.push(u.target);
    by.set(page, list);
  }
  const broken = [...by.entries()].flatMap(([page, links]) =>
    links.map((link) => ({ page, link })),
  );
  c.header("Cache-Control", "no-store");
  return c.json({ summary: { broken: broken.length, pages: by.size }, broken });
});

// ---- assets of the app ----
app.get("/_/fonts/:name", (c) => {
  const name = c.req.param("name");
  const dir = FONT_DIRS[name];
  if (!dir) return c.notFound();
  const file = join(ROOT, "node_modules", dir, name);
  if (!existsSync(file)) return c.notFound();
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  c.header("Content-Type", "font/woff2");
  return c.body(new Uint8Array(readFileSync(file)));
});
app.get("/_/mermaid/*", (c) => {
  const rel = c.req.path.slice("/_/mermaid/".length);
  const base = join(ROOT, "node_modules/mermaid/dist");
  const file = resolve(base, rel);
  if (
    !file.startsWith(`${base}/`) ||
    !/\.(m?js)$/.test(file) ||
    !existsSync(file)
  )
    return c.notFound();
  c.header("Cache-Control", "public, max-age=86400");
  c.header("Content-Type", "text/javascript; charset=utf-8");
  return c.body(new Uint8Array(readFileSync(file)));
});
app.get("/_/:file", (c, next) => {
  const f = files[`/_/${c.req.param("file")}`];
  if (!f) return next();
  c.header("Content-Type", f.type);
  c.header(
    "Cache-Control",
    c.req.query("v") ? "public, max-age=31536000, immutable" : "no-cache",
  );
  return c.body(new Uint8Array(f.body));
});

// ---- live updates ----
app.get("/_/events", (c) => {
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream) => {
    const off = vault.onChange((e) => {
      void stream.writeSSE({
        event: "change",
        data: JSON.stringify({ generation: e.generation }),
      });
    });
    stream.onAbort(off);
    await stream.writeSSE({
      event: "hello",
      data: JSON.stringify({ generation: vault.generation }),
    });
    while (!stream.aborted) {
      await stream.sleep(25_000);
      await stream
        .writeSSE({ event: "ping", data: "1" })
        .catch(() => undefined);
    }
    off();
  });
});

// ---- search ----
app.get("/_/titles.json", (c) => {
  const items = [...vault.notes.values()].map((n) => [
    n.title,
    urlOf(n.slug),
    n.path.includes("/") ? n.path.slice(0, n.path.lastIndexOf("/")) : "",
    n.modified ?? n.mtimeMs,
    n.type,
    n.aliases,
    n.tags.map((t) => t.toLowerCase()),
  ]);
  c.header("Cache-Control", "no-cache");
  return c.json({ gen: vault.generation, items });
});

const HIDDEN = (p: string) => p.split("/").some((s) => s.startsWith("."));

async function runPassages(
  q: string,
  params: URLSearchParams,
): Promise<{ rows: SearchRow[]; error?: string; ms: number }> {
  const since = Number(params.get("since") ?? "0");
  const tag = params.get("tag");
  // The palette types lower-case filters; vault-cortex matches folder and type with their real spelling.
  const wantFolder = (params.get("folder") ?? "").toLowerCase();
  let folder: string | undefined;
  if (wantFolder) {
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
  if (wantType) {
    for (const n of vault.notes.values()) {
      if (n.type && n.type.toLowerCase() === wantType) {
        type = n.type;
        break;
      }
    }
    type ??= params.get("type") ?? undefined;
  }
  const res = await passageSearch(
    q,
    {
      folder,
      tags: tag ? tag.split(",").filter(Boolean) : undefined,
      type,
      modifiedAfter:
        since > 0 ? new Date(since).toISOString().slice(0, 10) : undefined,
    },
    14,
  );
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
    error: res.error ? true : undefined,
  });
  return { rows, error: res.error, ms: res.ms };
}

app.get("/_/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim().slice(0, 200);
  c.header("Cache-Control", "no-store");
  if (q.length < 2) return c.json({ results: [] });
  const { rows, error } = await runPassages(q, new URL(c.req.url).searchParams);
  return c.json({
    results: rows.map((r) => ({
      title: r.title,
      url: r.url,
      path: r.path,
      snippet: r.snippet,
    })),
    error,
  });
});

app.get("/search", async (c) => {
  if (!vault.ready) return c.html(indexingPage(), 503);
  const q = (c.req.query("q") ?? "").trim().slice(0, 200);
  const ql = q.toLowerCase();
  const titleRows: SearchRow[] = [];
  if (ql) {
    for (const n of vault.notes.values()) {
      if (
        n.title.toLowerCase().includes(ql) ||
        n.aliases.some((a) => a.toLowerCase().includes(ql))
      )
        titleRows.push({ title: n.title, url: urlOf(n.slug), path: n.path });
      if (titleRows.length >= 12) break;
    }
  }
  const p =
    q.length >= 2
      ? await runPassages(q, new URL(c.req.url).searchParams)
      : { rows: [], error: undefined };
  c.header("Cache-Control", "no-store");
  return c.html(searchPage(vault, q, titleRows, p.rows, p.error));
});

// ---- one-time Obsidian sign-in lives in the setup process on SETUP_PORT ----
app.all("/setup/*", setupProxy);
app.all("/setup", setupProxy);
async function setupProxy(c: import("hono").Context) {
  const url = new URL(c.req.url);
  const headers = new Headers();
  for (const h of ["content-type", "sec-fetch-site", "origin", "accept"]) {
    const v = c.req.header(h);
    if (v) headers.set(h, v);
  }
  headers.set("host", c.req.header("host") ?? "localhost");
  try {
    const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
    const r = await fetch(
      `http://127.0.0.1:${SETUP_PORT}${url.pathname}${url.search}`,
      {
        method: c.req.method,
        headers,
        body: hasBody ? await c.req.arrayBuffer() : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(180_000),
      },
    );
    const out = new Headers();
    for (const h of ["content-type", "location", "set-cookie"]) {
      const v = r.headers.get(h);
      if (v) out.set(h, v);
    }
    out.set("Cache-Control", "no-store");
    return new Response(await r.arrayBuffer(), {
      status: r.status,
      headers: out,
    });
  } catch {
    return c.text("Setup is not available.", 502);
  }
}

// ---- notes, folders, tags, assets ----
function serveAsset(
  c: import("hono").Context,
  rel: string,
  mtimeMs: number,
  size: number,
) {
  const ext = extname(rel).slice(1).toLowerCase();
  const type = MIME[ext] ?? "application/octet-stream";
  const etag = `W/"${size}-${Math.floor(mtimeMs)}"`;
  c.header("ETag", etag);
  c.header("Cache-Control", "no-cache");
  c.header("Content-Type", type);
  c.header("Accept-Ranges", "bytes");
  if (ext === "svg")
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
    );
  if (!MIME[ext]) c.header("Content-Disposition", "attachment");
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  const full = join(vault.root, rel);
  const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "");
  let start = 0;
  let end = size - 1;
  let status: 200 | 206 = 200;
  if (range && (range[1] || range[2])) {
    if (range[1]) start = Number(range[1]);
    if (range[2])
      end = range[1] ? Math.min(Number(range[2]), size - 1) : size - 1;
    if (!range[1] && range[2]) start = Math.max(0, size - Number(range[2]));
    if (start > end || start >= size) return c.body(null, 416);
    status = 206;
    c.header("Content-Range", `bytes ${start}-${end}/${size}`);
  }
  c.header("Content-Length", String(end - start + 1));
  const stream = Readable.toWeb(
    createReadStream(full, { start, end }),
  ) as ReadableStream;
  return c.body(stream, status);
}

function pageResponse(
  c: import("hono").Context,
  html: string,
  status: 200 | 404 | 500 = 200,
) {
  c.header("Cache-Control", "no-cache");
  if (status === 200) {
    const etag = `W/"${createHash("sha1").update(html).digest("base64url").slice(0, 16)}"`;
    c.header("ETag", etag);
    if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  }
  return c.html(html, status);
}

app.get("/tags", (c) =>
  vault.ready
    ? pageResponse(c, tagsIndexPage(vault))
    : c.html(indexingPage(), 503),
);
app.get("/tags/*", (c) => {
  if (!vault.ready) return c.html(indexingPage(), 503);
  ensureLookups();
  const rest = decodeURIComponent(c.req.path.slice("/tags/".length)).replace(
    /\/+$/,
    "",
  );
  const tag = tagBySlug.get(rest);
  if (!tag)
    return pageResponse(
      c,
      notFoundPage(vault, c.req.path, readLastSync()),
      404,
    );
  return pageResponse(c, tagPage(vault, tag, vault.tags.get(tag)!));
});

app.get("*", (c) => {
  const t0 = performance.now();
  if (!vault.ready) return c.html(indexingPage(), 503);
  ensureLookups();
  let raw = c.req.path;
  try {
    raw = decodeURIComponent(raw);
  } catch {
    // keep the raw path
  }
  const trailing = raw.endsWith("/");
  let p = raw.replace(/^\/+|\/+$/g, "");
  if (p.endsWith(".html")) p = p.slice(0, -5);
  try {
    if (p === "") {
      const home = vault.bySlug.get("index");
      return pageResponse(
        c,
        home ? notePage(vault, home).html : homePage(vault),
      );
    }
    const lower = p.toLowerCase();
    const note = vault.bySlug.get(p) ?? vault.bySlug.get(lower);
    if (note && !(trailing && !note.slug.endsWith("/index"))) {
      const out = notePage(vault, note);
      reqStats.render.push(performance.now() - t0);
      return pageResponse(c, out.html);
    }
    const folderIndex = vault.bySlug.get(`${lower}/index`);
    if (folderIndex) return pageResponse(c, notePage(vault, folderIndex).html);
    const asset = vault.assetBySlug.get(p) ?? vault.assetBySlug.get(lower);
    if (asset) return serveAsset(c, asset.path, asset.mtimeMs, asset.size);
    const alias = vault.aliasToSlug.get(p) ?? vault.aliasToSlug.get(lower);
    if (alias) {
      const target = vault.bySlug.get(alias);
      if (target) return c.redirect(urlOf(target.slug), 302);
    }
    if (note) {
      return pageResponse(c, notePage(vault, note).html);
    }
    const folder = folderBySlug.get(p) ?? folderBySlug.get(lower);
    if (folder) {
      reqStats.render.push(performance.now() - t0);
      return pageResponse(c, folderPage(vault, folder));
    }
    return pageResponse(
      c,
      notFoundPage(vault, c.req.path, readLastSync()),
      404,
    );
  } catch (e) {
    lastError = `render failed (${hashPath(p)}): ${(e as Error).message}`;
    log("error", "render_failed", {
      path: hashPath(p),
      message: (e as Error).message,
    });
    return pageResponse(
      c,
      errorPage(
        vault,
        "This page could not be shown. The error is in the app log.",
      ),
      500,
    );
  }
});

app.onError((e, c) => {
  log("error", "request_failed", { message: e.message });
  return c.text("Internal error", 500);
});

export { app, vault };

async function main() {
  loadStatic();
  await initRenderer();
  serve({ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" }, (info) =>
    log("info", "listening", { port: info.port }),
  );
  const t0 = Date.now();
  await vault.start();
  log("info", "index_ready", {
    notes: vault.notes.size,
    assets: vault.assets.size,
    ms: Date.now() - t0,
    parseErrors: vault.parseErrors,
    unresolved: vault.unresolved.length,
  });
  watchMode = vault.startWatching();
  log("info", watchMode === "watching" ? "watch_ready" : "watch_unavailable");
  vault.onChange((e) =>
    log("info", "vault_change", {
      changed: e.changed,
      reindexMs: e.reindexMs,
      generation: e.generation,
      notes: vault.notes.size,
    }),
  );
  setInterval(() => {
    vault.rescanNow().catch((e) => {
      lastError = `scan failed: ${(e as Error).message}`;
    });
  }, 10_000).unref();
  setInterval(() => vault.persist(), 10 * 60_000).unref();
}

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === resolve(process.argv[1])
) {
  main().catch((e) => {
    log("error", "fatal", { message: (e as Error).message });
    process.exit(1);
  });
}
void layout;
void statSync;

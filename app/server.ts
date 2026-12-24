// The vault viewer: a small server-rendered app over the synced vault. No build step: every page is
// rendered from the in-memory index when it is asked for, so an edit is visible as soon as the
// file watcher has re-read the note. Logs carry counts and timings only, never note paths or titles.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { serve } from "@hono/node-server";
import { slugTag } from "@quartz-community/utils";
import { Hono } from "hono";
import { except } from "hono/combine";
import { compress } from "hono/compress";
import { streamSSE } from "hono/streaming";

import { vaultSource } from "./config.ts";
import { cortexConfigured } from "./cortex.ts";
import { pageResponse, serveAsset, setupProxy } from "./http.ts";
import { errorMessage, log, nowIso } from "./log.ts";
import { initRenderer } from "./markdown-hast.ts";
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
} from "./pages.ts";
import type { SearchRow } from "./pages.ts";
import { builtinSearch, runPassages } from "./passages.ts";
import { hashPath, urlOf } from "./vault-parse.ts";
import { Vault } from "./vault.ts";
import type { FolderNode } from "./vault.ts";

const HERE = dirname(fileURLToPath(import.meta.url));
const DATA = process.env.DATA_DIR ?? "/data";
const VAULT_DIR = process.env.VAULT_DIR ?? `${DATA}/vault`;
const STATE_DIR = process.env.STATE_DIR ?? `${DATA}/state`;
const PORT = Number(process.env.APP_PORT ?? "8080");
const SETUP_PORT = Number(process.env.SETUP_PORT ?? "8081");
const STARTED_AT = Date.now();

// ---- static assets, read once; the version in the URL makes them immutable ----
const files: Record<string, { body: Buffer; type: string }> = {};
function add(url: string, path: string, type: string) {
  files[url] = { body: readFileSync(path), type };
}
function loadStatic() {
  add("/_/app.css", join(HERE, "styles/app.css"), "text/css; charset=utf-8");
  add("/_/gui.css", join(HERE, "styles/gui.css"), "text/css; charset=utf-8");
  for (const f of ["app.js", "match.js", "theme.js"])
    add(`/_/${f}`, join(HERE, "static", f), "text/javascript; charset=utf-8");
  const h = createHash("sha256");
  for (const [k, f] of Object.entries(files).toSorted(([a], [b]) =>
    a < b ? -1 : 1,
  ))
    h.update(k).update(f.body);
  process.env.ASSET_VERSION = h.digest("hex").slice(0, 10);
}
const require = createRequire(import.meta.url);
const FONT_FILES: Record<string, string> = {
  "inter-latin-wght-normal.woff2":
    require.resolve("@fontsource-variable/inter/files/inter-latin-wght-normal.woff2"),
  "inter-latin-ext-wght-normal.woff2":
    require.resolve("@fontsource-variable/inter/files/inter-latin-ext-wght-normal.woff2"),
  "jetbrains-mono-latin-400-normal.woff2":
    require.resolve("@fontsource/jetbrains-mono/files/jetbrains-mono-latin-400-normal.woff2"),
  "jetbrains-mono-latin-500-normal.woff2":
    require.resolve("@fontsource/jetbrains-mono/files/jetbrains-mono-latin-500-normal.woff2"),
};
const MERMAID_DIST = dirname(
  require.resolve("mermaid/dist/mermaid.esm.min.mjs"),
);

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
  if (vaultSource() === "folder")
    return vault.ready && vault.notes.size > 0 ? "serving" : "reading-folder";
  if (!existsSync(join(STATE_DIR, "configured"))) return "awaiting-setup";
  if (readLastSync() === null && !vault.ready) return "waiting-for-first-sync";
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
  if (a.length === 0) return 0;
  const s = a.toSorted((x, y) => x - y);
  return (
    Math.round(
      (s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] ?? 0) * 10,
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
app.use("*", except("/_/events", compress()));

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
    lastCheckedAt:
      vault.lastScanAt !== 0 ? new Date(vault.lastScanAt).toISOString() : null,
    lastSyncAt: last !== null ? new Date(last * 1000).toISOString() : null,
    now: nowIso(),
    app: "vault-viewer",
    build: {
      mode: "live",
      notes: vault.notes.size,
      assets: vault.assets.size,
      generation: vault.generation,
      indexedAt:
        vault.indexedAt !== 0 ? new Date(vault.indexedAt).toISOString() : null,
      lastChangeAt:
        vault.lastChangeAt !== 0
          ? new Date(vault.lastChangeAt).toISOString()
          : null,
      watch: watchMode,
      ready: vault.ready,
    },
    links: { unresolved: vault.unresolved.length },
    search: {
      engine: cortexConfigured() ? "vault-cortex" : "builtin",
      passages: cortexConfigured() ? "configured" : "off",
      builtin: { ready: builtinSearch.ready, docs: builtinSearch.size },
    },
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
  const file = FONT_FILES[name];
  if (file === undefined || !existsSync(file)) return c.notFound();
  c.header("Cache-Control", "public, max-age=31536000, immutable");
  c.header("Content-Type", "font/woff2");
  return c.body(new Uint8Array(readFileSync(file)));
});
app.get("/_/mermaid/*", (c) => {
  const rel = c.req.path.slice("/_/mermaid/".length);
  const base = MERMAID_DIST;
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
    (c.req.query("v") ?? "") !== ""
      ? "public, max-age=31536000, immutable"
      : "no-cache",
  );
  return c.body(new Uint8Array(f.body));
});

// ---- live updates ----
app.get("/_/events", (c) => {
  c.header("Cache-Control", "no-cache, no-transform");
  c.header("X-Accel-Buffering", "no");
  return streamSSE(c, async (stream) => {
    const off = vault.onChange((e) => {
      stream
        .writeSSE({
          event: "change",
          data: JSON.stringify({ generation: e.generation }),
        })
        .catch(() => undefined);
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

app.get("/_/search", async (c) => {
  const q = (c.req.query("q") ?? "").trim().slice(0, 200);
  c.header("Cache-Control", "no-store");
  if (q.length < 2) return c.json({ results: [] });
  const { rows, error } = await runPassages(
    vault,
    q,
    new URL(c.req.url).searchParams,
  );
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
  if (ql !== "") {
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
      ? await runPassages(vault, q, new URL(c.req.url).searchParams)
      : { rows: [], error: undefined };
  c.header("Cache-Control", "no-store");
  return c.html(searchPage(vault, q, titleRows, p.rows, p.error));
});

// ---- one-time Obsidian sign-in lives in the setup process on SETUP_PORT ----
if (vaultSource() === "sync") {
  app.all("/setup/*", (c) => setupProxy(c, SETUP_PORT));
  app.all("/setup", (c) => setupProxy(c, SETUP_PORT));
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
  const paths = tag === undefined ? undefined : vault.tags.get(tag);
  if (tag === undefined || paths === undefined)
    return pageResponse(
      c,
      notFoundPage(vault, c.req.path, readLastSync()),
      404,
    );
  return pageResponse(c, tagPage(vault, tag, paths));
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
    if (asset)
      return serveAsset(c, vault.root, asset.path, asset.mtimeMs, asset.size);
    const alias = vault.aliasToSlug.get(p) ?? vault.aliasToSlug.get(lower);
    if (alias !== undefined) {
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
    lastError = `render failed (${hashPath(p)}): ${errorMessage(e)}`;
    log("error", "render_failed", {
      path: hashPath(p),
      message: errorMessage(e),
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

async function main() {
  loadStatic();
  await initRenderer();
  serve({ fetch: app.fetch, port: PORT, hostname: "0.0.0.0" }, (info) => {
    log("info", "listening", { port: info.port });
  });
  const t0 = Date.now();
  await vault.start();
  log("info", "index_ready", {
    notes: vault.notes.size,
    assets: vault.assets.size,
    ms: Date.now() - t0,
    parseErrors: vault.parseErrors,
    unresolved: vault.unresolved.length,
  });
  builtinSearch.sync(vault).catch(() => undefined);
  watchMode = vault.startWatching();
  log("info", watchMode === "watching" ? "watch_ready" : "watch_unavailable");
  vault.onChange(() => {
    builtinSearch.sync(vault).catch(() => undefined);
  });
  vault.onChange((e) => {
    log("info", "vault_change", {
      changed: e.changed,
      reindexMs: e.reindexMs,
      generation: e.generation,
      notes: vault.notes.size,
    });
  });
  setInterval(() => {
    vault.rescanNow().catch((e: unknown) => {
      lastError = `scan failed: ${errorMessage(e)}`;
    });
  }, 10_000).unref();
  setInterval(() => {
    vault.persist();
  }, 10 * 60_000).unref();
}

const entry = process.argv[1];
if (entry !== undefined && fileURLToPath(import.meta.url) === resolve(entry)) {
  main().catch((e: unknown) => {
    log("error", "fatal", { message: errorMessage(e) });
    process.exit(1);
  });
}

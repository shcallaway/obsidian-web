// HTTP helpers: static MIME types, ranged asset responses, page responses and the setup-page proxy.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { extname, join } from "node:path";
import { Readable } from "node:stream";

import type { Context } from "hono";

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

export function serveAsset(
  c: Context,
  root: string,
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
  if (MIME[ext] === undefined) c.header("Content-Disposition", "attachment");
  if (c.req.header("if-none-match") === etag) return c.body(null, 304);
  const full = join(root, rel);
  const range = /^bytes=(\d*)-(\d*)$/.exec(c.req.header("range") ?? "");
  let start = 0;
  let end = size - 1;
  let status: 200 | 206 = 200;
  const from = range?.[1] ?? "";
  const to = range?.[2] ?? "";
  if (from !== "" || to !== "") {
    if (from !== "") start = Number(from);
    if (to !== "")
      end = from !== "" ? Math.min(Number(to), size - 1) : size - 1;
    if (from === "" && to !== "") start = Math.max(0, size - Number(to));
    if (start > end || start >= size) return c.body(null, 416);
    status = 206;
    c.header("Content-Range", `bytes ${start}-${end}/${size}`);
  }
  c.header("Content-Length", String(end - start + 1));
  return c.body(Readable.toWeb(createReadStream(full, { start, end })), status);
}

export function pageResponse(
  c: Context,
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

export async function setupProxy(c: Context, setupPort: number) {
  const url = new URL(c.req.url);
  const headers = new Headers();
  for (const h of ["content-type", "sec-fetch-site", "origin", "accept"]) {
    const v = c.req.header(h);
    if (v !== undefined && v !== "") headers.set(h, v);
  }
  headers.set("host", c.req.header("host") ?? "localhost");
  try {
    const hasBody = c.req.method !== "GET" && c.req.method !== "HEAD";
    const r = await fetch(
      `http://127.0.0.1:${setupPort}${url.pathname}${url.search}`,
      {
        method: c.req.method,
        headers,
        ...(hasBody ? { body: await c.req.arrayBuffer() } : {}),
        redirect: "manual",
        signal: AbortSignal.timeout(180_000),
      },
    );
    const out = new Headers();
    for (const h of ["content-type", "location", "set-cookie"]) {
      const v = r.headers.get(h);
      if (v !== null && v !== "") out.set(h, v);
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

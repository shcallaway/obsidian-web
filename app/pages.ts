import { readFileSync } from "node:fs";
import { join } from "node:path";

// Page templates: server-rendered HTML strings (every dynamic value goes through esc()).
import { slugTag } from "@quartz-community/utils";

import { obsidianVaultName, siteTitle, timeZone } from "./config.ts";
import { firstNonEmpty, lookupAll, orDefault } from "./guards.ts";
import { esc, renderCached } from "./markdown.ts";
import type { Rendered } from "./markdown.ts";
import { tokenize } from "./obsidian.ts";
import { splitFrontmatter, urlOf } from "./vault-parse.ts";
import type { Note } from "./vault-parse.ts";
import type { FolderNode, Vault } from "./vault.ts";

const VAULT_NAME = siteTitle;
const dateFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: timeZone(),
  month: "short",
  day: "numeric",
  year: "numeric",
});
const timeFmt = new Intl.DateTimeFormat("en-US", {
  timeZone: timeZone(),
  hour: "numeric",
  minute: "2-digit",
  timeZoneName: "short",
});
const fmtDate = (ms: number) => dateFmt.format(ms);
const timeEl = (ms: number) =>
  `<time datetime="${new Date(ms).toISOString()}">${fmtDate(ms)}</time>`;

function assetVersion(): string {
  return orDefault(process.env.ASSET_VERSION, "dev");
}

const ICON_SEARCH =
  '<svg class="ic" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="9" cy="9" r="5.5"/><path d="m13.2 13.2 3.6 3.6" stroke-linecap="round"/></svg>';
const CHEV =
  '<svg class="ic chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 4 4 4-4 4"/></svg>';
const CHEV_OPEN =
  '<svg class="ic chev" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
const ICON_MENU =
  '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M3 6h14M3 10h14M3 14h14"/></svg>';
const ICON_TOC =
  '<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="M3 5h14M7 10h10M7 15h10"/></svg>';

interface Layout {
  title: string;
  vault: Vault;
  body: string;
  toc?: Rendered["toc"];
  currentPath?: string; // note path
  currentFolder?: string; // folder path (for the explorer)
  mermaid?: boolean;
  slug?: string;
  crumbs?: string;
}

function railHtml(
  v: Vault,
  currentPath: string | undefined,
  currentFolder: string | undefined,
): string {
  const recent = v.recent(6);
  const recentHtml = recent
    .map(
      (n) =>
        `<li><a href="${esc(urlOf(n.slug))}"${n.path === currentPath ? ' aria-current="page"' : ""}>${esc(n.title)}</a></li>`,
    )
    .join("");
  const folder = currentFolder ?? "";
  const chain: string[] = [""];
  if (folder) {
    const parts = folder.split("/");
    for (let i = 1; i <= parts.length; i++)
      chain.push(parts.slice(0, i).join("/"));
  }
  const lines: string[] = [];
  const walk = (path: string, depth: number) => {
    const f = v.folders.get(path);
    if (!f) return;
    const subs = lookupAll(v.folders, f.folders).toSorted((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const s of subs) {
      const open = chain.includes(s.path);
      const isCurrent = s.path === folder && currentPath === undefined;
      lines.push(
        `<li style="--d:${depth}"><a class="fold" href="${esc(folderUrl(s.path))}"${isCurrent ? ' aria-current="page"' : ""}>${open ? CHEV_OPEN : CHEV}<span>${esc(s.name)}</span><span class="n">${s.total}</span></a></li>`,
      );
      if (open) {
        walk(s.path, depth + 1);
        if (s.path === folder) {
          const shown = s.notes.slice(0, 40);
          for (const n of shown) {
            lines.push(
              `<li style="--d:${depth + 1}"><a href="${esc(urlOf(n.slug))}"${n.path === currentPath ? ' aria-current="page"' : ""}>${esc(n.title)}</a></li>`,
            );
          }
          if (s.notes.length > shown.length)
            lines.push(
              `<li style="--d:${depth + 1}"><a class="more" href="${esc(folderUrl(s.path))}">${s.notes.length - shown.length} more</a></li>`,
            );
        }
      }
    }
  };
  walk("", 0);
  return `<aside class="rail" id="rail"><a class="vault" href="/"><span class="dot">${esc(VAULT_NAME().slice(0, 1).toUpperCase())}</span>${esc(VAULT_NAME())}</a>
<button class="searchbtn" type="button" data-open-palette>${ICON_SEARCH}<span>Search</span><kbd>&#8984;K</kbd></button>
<h6>Recent</h6><ul>${recentHtml}</ul>
<h6>Folders</h6><ul class="tree">${lines.join("")}</ul>
<div class="rail-foot"><button type="button" data-theme-toggle>Light / dark</button></div></aside>`;
}

export function folderUrl(path: string): string {
  if (path === "") return "/";
  return `/${path
    .split("/")
    .map((s) => encodeURIComponent(slugSegment(s)))
    .join("/")}/`;
}
function slugSegment(s: string): string {
  return s
    .normalize("NFC")
    .replace(/\s/g, "-")
    .replace(/&/g, "-and-")
    .replace(/%/g, "-percent")
    .replace(/\?/g, "")
    .replace(/#/g, "")
    .replace(/[<>:"|*]/g, "")
    .toLowerCase();
}

function layout(o: Layout): string {
  const v = o.vault;
  const toc = (o.toc ?? []).filter((h) => h.depth >= 2 && h.depth <= 3);
  const showToc = toc.length >= 3;
  const tocHtml = showToc
    ? `<nav class="toc" aria-label="On this page"><h6>On this page</h6>${toc.map((h) => `<a class="${h.depth === 3 ? "l3" : ""}" href="#${esc(h.id)}">${esc(h.text)}</a>`).join("")}</nav>`
    : "";
  const ver = assetVersion();
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${esc(o.title)}</title>
<script src="/_/theme.js?v=${ver}"></script>
<link rel="stylesheet" href="/_/gui.css?v=${ver}"><link rel="stylesheet" href="/_/app.css?v=${ver}">
<link rel="preload" href="/_/fonts/inter-latin-wght-normal.woff2" as="font" type="font/woff2" crossorigin>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230f1011'/%3E%3Ctext x='16' y='22' font-family='Inter,sans-serif' font-size='18' font-weight='700' text-anchor='middle' fill='white'%3E${esc(VAULT_NAME().slice(0, 1).toUpperCase())}%3C/text%3E%3C/svg%3E">
</head><body${o.mermaid === true ? ' data-mermaid="1"' : ""} data-gen="${v.generation}"${o.slug !== undefined ? ` data-slug="${esc(o.slug)}"` : ""}>
<div class="app" id="shell">
<div class="topbar"><button class="ib" type="button" data-nav aria-label="Folders">${ICON_MENU}</button><a class="nm" href="/">${esc(VAULT_NAME())}</a>${showToc ? `<button class="ib" type="button" data-toc aria-label="On this page">${ICON_TOC}</button>` : ""}<button class="ib" type="button" data-open-palette aria-label="Search">${ICON_SEARCH}</button></div>
${railHtml(v, o.currentPath, o.currentFolder)}
<div class="nav-scrim" data-nav></div>
<main class="page${showToc ? "" : " no-toc"}" id="content"><div class="col">${o.crumbs ?? ""}${o.body}</div>${tocHtml}</main>
</div>
<div class="pal-scrim" id="pal-scrim"></div>
<div class="pal" id="pal" role="dialog" aria-modal="true" aria-label="Search"><div class="pal-q">${ICON_SEARCH}<input id="pal-input" type="search" placeholder="Search notes" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Search notes"><button type="button" id="pal-close">Esc</button></div><div class="pal-filters" id="pal-filters"></div><div class="pal-res" id="pal-res" role="listbox"></div><div class="pal-hint">↑↓ to move, Enter to open, ⌘Enter for a new tab. Filter with #tag, /folder, type:x, edited:7d.</div></div>
<script type="module" src="/_/app.js?v=${ver}"></script>
</body></html>`;
}

function crumbs(parts: Array<{ name: string; href?: string }>): string {
  if (parts.length === 0) return "";
  return `<nav class="crumbs" aria-label="Breadcrumb">${parts.map((p) => (p.href !== undefined ? `<a href="${esc(p.href)}">${esc(p.name)}</a>` : `<span style="margin:0">${esc(p.name)}</span>`)).join("<span>/</span>")}</nav>`;
}

function folderCrumbs(folderPath: string, last?: string): string {
  const parts: Array<{ name: string; href?: string }> = [];
  if (folderPath !== "") {
    const segs = folderPath.split("/");
    for (const [i, name] of segs.entries())
      parts.push({
        name,
        href: folderUrl(segs.slice(0, i + 1).join("/")),
      });
  }
  if (last !== undefined && last !== "") parts.push({ name: last });
  return crumbs(parts);
}

const obsidianUrl = (path: string) =>
  `obsidian://open?vault=${encodeURIComponent(obsidianVaultName())}&file=${encodeURIComponent(path.replace(/\.md$/, ""))}`;

const HIDDEN_PROPS = new Set([
  "tags",
  "tag",
  "aliases",
  "alias",
  "title",
  "cssclasses",
  "cssclass",
  "permalink",
  "publish",
  "created",
  "modified",
  "date",
  "updated",
  "type",
  "status",
]);

function scalarText(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean" || typeof v === "bigint")
    return String(v);
  return "";
}

function propValue(v: unknown, vault: Vault, from: Note): string {
  if (Array.isArray(v))
    return v.map((x) => propValue(x, vault, from)).join(", ");
  if (v instanceof Date) return esc(fmtDate(v.getTime()));
  if (typeof v === "object" && v !== null) return esc(JSON.stringify(v));
  const s = scalarText(v);
  return tokenize(s)
    .map((t) => {
      if (t.t === "link") {
        const r = vault.resolve(t.target, from.path);
        const label = t.label || t.target;
        if (r.kind === "note" && r.note)
          return `<a href="${esc(urlOf(r.note.slug))}">${esc(label)}</a>`;
        return `<span class="unresolved">${esc(label)}</span>`;
      }
      return t.t === "tag" ? `#${esc(t.v)}` : esc(t.t === "hl" ? t.v : t.v);
    })
    .join("");
}

function backlinksHtml(v: Vault, note: Note): string {
  const srcs = lookupAll(v.notes, v.backlinks.get(note.path) ?? []);
  if (srcs.length === 0) return "";
  srcs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const shown = srcs.slice(0, 30);
  const rows = shown
    .map((s) => {
      const folder = s.path.includes("/")
        ? s.path.slice(0, s.path.lastIndexOf("/"))
        : "";
      const snip = snippetFor(v, s, note);
      return `<a class="bl" href="${esc(urlOf(s.slug))}"><div class="t">${esc(s.title)}${folder ? `<span class="f">${esc(folder)}</span>` : ""}</div>${snip ? `<div class="s">${snip}</div>` : ""}</a>`;
    })
    .join("");
  const more =
    srcs.length > shown.length
      ? `<p class="lede">${srcs.length - shown.length} more notes link here.</p>`
      : "";
  return `<section class="linked" aria-label="Linked from"><h2>Linked from</h2>${rows}${more}</section>`;
}

type Tok = ReturnType<typeof tokenize>[number];
function plainToken(x: Tok): string {
  if (x.t === "link")
    return `\uE000${firstNonEmpty(x.label, x.target, x.anchor)}\uE001`;
  if (x.t === "tag") return `#${x.v}`;
  return x.v;
}

/** The sentence in `from` that mentions `target`, with the link text in bold. */
function snippetFor(v: Vault, from: Note, target: Note): string {
  let src: string;
  try {
    src = splitFrontmatter(readFileSync(join(v.root, from.path), "utf8")).body;
  } catch {
    return "";
  }
  for (const line of src.split("\n")) {
    if (!line.includes("[[") && !line.includes("](")) continue;
    const toks = tokenize(line);
    for (const t of toks) {
      if (t.t !== "link" || t.embed) continue;
      const r = v.resolve(t.target, from.path);
      if (r.kind === "note" && r.note?.path === target.path) {
        const plain = toks
          .map(plainToken)
          .join("")
          .replace(/^[\s>*+\-\d.]+\[?[ xX]?\]?\s*/, "")
          .replace(/[*_`]/g, "");
        const i = plain.indexOf("\uE000");
        const start = Math.max(0, i - 90);
        let cut = plain.slice(start, start + 260);
        if (start > 0) cut = `…${cut}`;
        return esc(cut)
          .replace(/\uE000/g, "<b>")
          .replace(/\uE001/g, "</b>")
          .replace(/\uE000|\uE001/g, "");
      }
    }
  }
  return "";
}

export function notePage(
  v: Vault,
  note: Note,
): { html: string; rendered: Rendered } {
  const rendered = renderCached(v, note);
  const folder = note.path.includes("/")
    ? note.path.slice(0, note.path.lastIndexOf("/"))
    : "";
  const edited = note.modified ?? note.mtimeMs;
  const metaBits: string[] = [`Edited ${timeEl(edited)}`];
  if (note.type) metaBits.push(esc(note.type));
  if (note.status) metaBits.push(esc(note.status));
  const tagHtml = note.tags
    .map((t) => `<a class="tag" href="/tags/${esc(slugTag(t))}">#${esc(t)}</a>`)
    .join("");
  metaBits.push(
    `<a href="${esc(obsidianUrl(note.path))}">Open in Obsidian</a>`,
  );
  const meta = `<p class="meta">${metaBits.join('<span class="sep">·</span>')}${tagHtml ? `<span class="tags">${tagHtml}</span>` : ""}</p>`;
  const props = Object.entries(note.props).filter(
    ([k, val]) =>
      !HIDDEN_PROPS.has(k.toLowerCase()) &&
      val !== null &&
      val !== "" &&
      !(Array.isArray(val) && val.length === 0),
  );
  const propsHtml = props.length
    ? `<dl class="props">${props.map(([k, val]) => `<dt>${esc(k)}</dt><dd>${propValue(val, v, note)}</dd>`).join("")}</dl>`
    : "";
  const isHome = note.slug === "index";
  const body = `${isHome ? "" : ""}<h1 class="page-title">${esc(note.title)}</h1>${meta}<article class="gui-prose" data-variant="reading" data-path-hash="">${rendered.html}</article>${propsHtml}${backlinksHtml(v, note)}`;
  const html = layout({
    title: `${note.title} · ${VAULT_NAME()}`,
    vault: v,
    body,
    toc: rendered.toc,
    currentPath: note.path,
    currentFolder: folder,
    mermaid: rendered.mermaid,
    slug: note.slug,
    crumbs: folderCrumbs(folder),
  });
  return { html, rendered };
}

function listRows(notes: Note[], showFolder = true): string {
  return `<ul class="list">${notes
    .map((n) => {
      const folder = n.path.includes("/")
        ? n.path.slice(0, n.path.lastIndexOf("/"))
        : "";
      return `<li><a class="row" href="${esc(urlOf(n.slug))}"><span class="t">${esc(n.title)}</span>${showFolder && folder ? `<span class="f">${esc(folder)}</span>` : ""}<time datetime="${new Date(n.modified ?? n.mtimeMs).toISOString()}">${fmtDate(n.modified ?? n.mtimeMs)}</time></a></li>`;
    })
    .join("")}</ul>`;
}

export function homePage(v: Vault): string {
  const recent = v.recent(12);
  const top = lookupAll(v.folders, v.folders.get("")?.folders ?? []).toSorted(
    (a, b) => a.name.localeCompare(b.name),
  );
  const cards = top
    .map(
      (f) =>
        `<a href="${esc(folderUrl(f.path))}"><span>${esc(f.name)}</span><span class="n">${f.total}</span></a>`,
    )
    .join("");
  const body = `<h1 class="page-title">${esc(VAULT_NAME())}</h1><p class="meta">${v.notes.size.toLocaleString("en-US")} notes</p><h2 class="section-title">Recently edited</h2>${listRows(recent)}${cards !== "" ? `<h2 class="section-title">Folders</h2><div class="cards">${cards}</div>` : ""}`;
  return layout({ title: VAULT_NAME(), vault: v, body, currentFolder: "" });
}

export function folderPage(v: Vault, f: FolderNode): string {
  const subs = lookupAll(v.folders, f.folders).toSorted((a, b) =>
    a.name.localeCompare(b.name),
  );
  const cards = subs
    .map(
      (s) =>
        `<a href="${esc(folderUrl(s.path))}"><span>${esc(s.name)}</span><span class="n">${s.total}</span></a>`,
    )
    .join("");
  const notes = [...f.notes].toSorted(
    (a, b) => (b.modified ?? b.mtimeMs) - (a.modified ?? a.mtimeMs),
  );
  const parent = f.path.includes("/")
    ? f.path.slice(0, f.path.lastIndexOf("/"))
    : "";
  let folderBody = "";
  if (notes.length > 0) folderBody = listRows(notes, false);
  else if (subs.length === 0)
    folderBody = '<p class="state">This folder is empty.</p>';
  const body = `<h1 class="page-title">${esc(f.name)}</h1><p class="meta">${f.total} ${f.total === 1 ? "note" : "notes"}</p>${cards !== "" ? `<div class="cards">${cards}</div>` : ""}${folderBody}`;
  return layout({
    title: `${f.name} · ${VAULT_NAME()}`,
    vault: v,
    body,
    currentFolder: f.path,
    crumbs: folderCrumbs(parent),
  });
}

export function tagPage(v: Vault, tag: string, paths: Set<string>): string {
  const notes = lookupAll(v.notes, paths).toSorted(
    (a, b) => (b.modified ?? b.mtimeMs) - (a.modified ?? a.mtimeMs),
  );
  const children = [...v.tags.keys()]
    .filter(
      (t) =>
        t.startsWith(`${tag}/`) &&
        t.split("/").length === tag.split("/").length + 1,
    )
    .toSorted();
  const tagSize = (t: string) => v.tags.get(t)?.size ?? 0;
  const sub = children
    .map(
      (t) =>
        `<a href="/tags/${esc(slugTag(t))}"><span>#${esc(t.split("/").pop() ?? t)}</span><span class="n">${tagSize(t)}</span></a>`,
    )
    .join("");
  const body = `<h1 class="page-title">#${esc(tag)}</h1><p class="meta">${notes.length} ${notes.length === 1 ? "note" : "notes"}</p>${sub !== "" ? `<div class="cards">${sub}</div>` : ""}${listRows(notes)}`;
  return layout({
    title: `#${tag} · ${VAULT_NAME()}`,
    vault: v,
    body,
    crumbs: crumbs([{ name: "Tags", href: "/tags" }]),
  });
}

export function tagsIndexPage(v: Vault): string {
  const tagSize = (t: string) => v.tags.get(t)?.size ?? 0;
  const top = [...v.tags.keys()]
    .filter((t) => !t.includes("/"))
    .toSorted((a, b) => tagSize(b) - tagSize(a) || a.localeCompare(b));
  const cards = top
    .map(
      (t) =>
        `<a href="/tags/${esc(slugTag(t))}"><span>#${esc(t)}</span><span class="n">${tagSize(t)}</span></a>`,
    )
    .join("");
  return layout({
    title: `Tags · ${VAULT_NAME()}`,
    vault: v,
    body: `<h1 class="page-title">Tags</h1><p class="meta">${top.length} tags</p><div class="cards">${cards}</div>`,
  });
}

export interface SearchRow {
  title: string;
  url: string;
  path: string;
  snippet?: string;
}
export function searchPage(
  v: Vault,
  q: string,
  titleRows: SearchRow[],
  passages: SearchRow[],
  error?: string,
): string {
  const row = (r: SearchRow) =>
    `<a class="bl" href="${esc(r.url)}"><div class="t">${esc(r.title)}<span class="f">${esc(r.path)}</span></div>${r.snippet !== undefined && r.snippet !== "" ? `<div class="s">${esc(r.snippet)}</div>` : ""}</a>`;
  let inNotes = "";
  if (error !== undefined && error !== "")
    inNotes = `<p class="state">${esc(error)}</p>`;
  else if (passages.length > 0) inNotes = passages.map(row).join("");
  else if (q !== "")
    inNotes = '<p class="state">Nothing found inside notes.</p>';
  const body = `<h1 class="page-title">Search</h1><form class="meta" action="/search" method="get" role="search"><input name="q" value="${esc(q)}" aria-label="Search notes" style="width:min(28rem,100%);height:2.5rem;padding:0 .75rem;border:0;border-radius:8px;background:var(--muted);color:var(--foreground);font:inherit"></form>
${titleRows.length > 0 ? `<section class="linked"><h2>Titles</h2>${titleRows.map(row).join("")}</section>` : ""}
<section class="linked"><h2>In notes</h2>${inNotes}</section>`;
  return layout({ title: `Search · ${VAULT_NAME()}`, vault: v, body });
}

export function notFoundPage(
  v: Vault,
  urlPath: string,
  lastSyncAt: number | null,
): string {
  const name = decodeURIComponent(
    urlPath.split("/").findLast((seg) => seg !== "") ?? "",
  ).replace(/-/g, " ");
  const similar = v.similar(name);
  const synced =
    lastSyncAt !== null && lastSyncAt !== 0
      ? `Last synced ${timeFmt.format(lastSyncAt * 1000)}.`
      : "The vault has not synced yet.";
  const list =
    similar.length > 0
      ? `<p class="lede" style="margin-top:1.5rem">Did you mean</p><ul class="suggest">${similar.map((n) => `<li><a href="${esc(urlOf(n.slug))}">${esc(n.title)}</a></li>`).join("")}</ul>`
      : "";
  const body = `<h1 class="page-title">Not here yet</h1><div class="state"><strong>There is no note at this address.</strong> ${esc(synced)} If it was just written, this page opens by itself the moment the note arrives.</div>${list}`;
  return layout({
    title: `Not found · ${VAULT_NAME()}`,
    vault: v,
    body,
    slug: `__missing__${urlPath}`,
  });
}

export function errorPage(v: Vault, message: string): string {
  return layout({
    title: `Error · ${VAULT_NAME()}`,
    vault: v,
    body: `<h1 class="page-title">Something went wrong</h1><div class="state">${esc(message)}</div>`,
  });
}

export function indexingPage(): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="3"><title>${esc(VAULT_NAME())}</title><body style="font:15px system-ui;padding:3rem">Reading the vault. This page refreshes by itself.`;
}

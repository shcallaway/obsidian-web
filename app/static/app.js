import { highlight, matchTitles, parseQuery } from "./match.js";

/** @typedef {import("./match.js").Item} Item */

/**
 * @param {string} s
 * @param {ParentNode} [r]
 */
const $ = (s, r = document) => r.querySelector(s);

/**
 * The element for a selector that every page has; a page without it is broken.
 * @template {HTMLElement} T
 * @param {string} sel
 * @param {new () => T} ctor
 * @returns {T}
 */
function need(sel, ctor) {
  const el = document.querySelector(sel);
  if (!(el instanceof ctor)) throw new TypeError(`missing ${sel}`);
  return el;
}

/**
 * @param {Event} e
 * @param {string} sel
 * @returns {Element | null}
 */
const closest = (e, sel) =>
  e.target instanceof Element ? e.target.closest(sel) : null;

/** @type {Record<string, string>} */
const ESCAPES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
/** @param {string} s */
const esc = (s) => s.replace(/[&<>"']/g, (c) => ESCAPES[c] ?? c);

/**
 * @param {string} text
 * @param {string[]} words
 */
const mark = (text, words) => {
  const ranges = highlight(text, words);
  let out = "";
  let at = 0;
  for (const [a, b] of ranges) {
    out += `${esc(text.slice(at, a))}<em>${esc(text.slice(a, b))}</em>`;
    at = b;
  }
  return out + esc(text.slice(at));
};

const prefersDark = () => matchMedia("(prefers-color-scheme: dark)").matches;
const isDark = () => {
  const root = document.documentElement;
  return (
    root.classList.contains("dark") ||
    (!root.classList.contains("light") && prefersDark())
  );
};

// ---- navigation, theme, contents (phone) ----
/** @param {Event} e */
function resetToc(e) {
  if (e.currentTarget instanceof HTMLElement)
    e.currentTarget.style.cssText = "";
}

document.addEventListener("click", (e) => {
  if (closest(e, "[data-nav]") !== null)
    document.body.classList.toggle("nav-open");
  if (closest(e, "[data-theme-toggle]") !== null) {
    const next = isDark() ? "light" : "dark";
    const root = document.documentElement;
    root.classList.remove("dark", "light");
    root.classList.add(next);
    try {
      localStorage.setItem("theme", next);
    } catch {
      // storage blocked: the choice lasts for this page only
    }
    renderMermaid().catch(() => undefined);
  }
  if (closest(e, "[data-toc]") !== null) {
    const toc = $(".toc");
    if (toc instanceof HTMLElement) {
      toc.style.cssText =
        "display:block;position:fixed;inset:3.25rem 0 0 0;z-index:25;background:var(--background);padding:1rem 1.25rem;overflow:auto";
      toc.addEventListener("click", resetToc);
    }
  }
  if (closest(e, "[data-open-palette]") !== null) openPalette();
  if (closest(e, "a[href^='#']") !== null)
    document.body.classList.remove("nav-open");
});
window.addEventListener("keydown", (e) => {
  const active = document.activeElement;
  const typing =
    active !== null &&
    (/^(INPUT|TEXTAREA|SELECT)$/.test(active.tagName) ||
      (active instanceof HTMLElement && active.isContentEditable));
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openPalette();
  } else if (e.key === "/" && !typing) {
    e.preventDefault();
    openPalette();
  }
});

// ---- palette ----
const pal = need("#pal", HTMLElement);
const scrim = need("#pal-scrim", HTMLElement);
const input = need("#pal-input", HTMLInputElement);
const resBox = need("#pal-res", HTMLElement);
const chipBox = need("#pal-filters", HTMLElement);
/** @type {Item[] | null} */
let titles = null;
let titlesGen = -1;
/** @type {Promise<Item[]> | null} */
let loading = null;
/** @type {string[]} */
let rows = [];
let sel = 0;
let passageTimer = 0;
/** @type {AbortController | null} */
let passageCtl = null;
let passageState = { q: "", html: "" };
/** @type {Array<{ label: string; tok: string }>} */
let currentChips = [];

/** @param {unknown} x @returns {x is Item} */
function isItem(x) {
  return (
    Array.isArray(x) &&
    x.length >= 7 &&
    typeof x[0] === "string" &&
    typeof x[1] === "string" &&
    typeof x[2] === "string" &&
    typeof x[3] === "number" &&
    typeof x[4] === "string" &&
    Array.isArray(x[5]) &&
    Array.isArray(x[6])
  );
}

/** @param {unknown} j */
function parseTitles(j) {
  if (typeof j !== "object" || j === null) throw new TypeError("bad titles");
  const items = "items" in j && Array.isArray(j.items) ? j.items : [];
  const gen = "gen" in j && typeof j.gen === "number" ? j.gen : -1;
  return { items: items.filter(isItem), gen };
}

async function fetchTitles() {
  const r = await fetch("/_/titles.json", { cache: "no-cache" });
  const j = parseTitles(await r.json());
  titles = j.items;
  titlesGen = j.gen;
  return j.items;
}

/** @param {boolean} [force] */
function loadTitles(force = false) {
  if (titles !== null && !force) return Promise.resolve(titles);
  loading ??= fetchTitles().finally(() => {
    loading = null;
  });
  return loading;
}
window.addEventListener("load", () => {
  setTimeout(() => {
    loadTitles().catch(() => undefined);
  }, 1200);
});

function openPalette() {
  pal.classList.add("open");
  scrim.classList.add("open");
  document.body.classList.remove("nav-open");
  input.focus();
  input.select();
  loadTitles()
    .then(update)
    .catch(() => undefined);
  update();
}
function closePalette() {
  pal.classList.remove("open");
  scrim.classList.remove("open");
}
scrim.addEventListener("click", closePalette);
need("#pal-close", HTMLElement).addEventListener("click", closePalette);
chipBox.addEventListener("click", (e) => {
  const b = closest(e, "[data-chip]");
  if (!(b instanceof HTMLElement)) return;
  const tok = currentChips.at(Number(b.dataset["chip"]))?.tok;
  if (tok === undefined) return;
  input.value = input.value
    .split(/\s+/)
    .filter((x) => x !== tok)
    .join(" ");
  update();
  input.focus();
});

function update() {
  const raw = input.value;
  const f = parseQuery(raw);
  currentChips = f.chips;
  chipBox.innerHTML = f.chips
    .map(
      (c, i) =>
        `<button type="button" class="chip" data-chip="${i}">${esc(c.label)} <span aria-hidden="true">×</span></button>`,
    )
    .join("");
  const matches = titles === null ? [] : matchTitles(titles, f, 8);
  /** @type {string[]} */
  const html = [];
  const hasQuery = f.words.length > 0 || f.chips.length > 0;
  html.push(`<div class="pal-grp">${hasQuery ? "Notes" : "Recent"}</div>`);
  if (titles === null) html.push('<div class="pal-note">Loading notes…</div>');
  else if (matches.length === 0)
    html.push('<div class="pal-note">No note titles match.</div>');
  rows = [];
  for (const m of matches) {
    const [title, url, folder] = m.item;
    rows.push(url);
    html.push(
      `<a class="pal-row" role="option" href="${esc(url)}" data-i="${rows.length - 1}"><div class="t">${mark(title, f.words)}${m.alias !== "" ? `<span class="al">${mark(m.alias, f.words)}</span>` : ""}</div><div class="p">${esc(folder === "" ? "Vault root" : folder)}</div></a>`,
    );
  }
  if (hasQuery && f.text.length >= 2) {
    html.push('<div class="pal-grp">In notes</div>');
    if (passageState.q === raw) {
      html.push(passageState.html);
    } else html.push('<div class="pal-note" data-passages>Searching…</div>');
  }
  resBox.innerHTML = html.join("");
  if (passageState.q === raw) indexPassageRows();
  sel = Math.min(sel, Math.max(0, rows.length - 1));
  paintSel();
  clearTimeout(passageTimer);
  if (hasQuery && f.text.length >= 2 && passageState.q !== raw)
    passageTimer = setTimeout(() => {
      passages(raw, f).catch(() => undefined);
    }, 150);
}

function indexPassageRows() {
  for (const a of resBox.querySelectorAll("[data-passage-row]")) {
    if (!(a instanceof HTMLElement)) continue;
    a.dataset["i"] = String(rows.length);
    rows.push(a.getAttribute("href") ?? "");
  }
}

/**
 * @param {unknown} j
 * @returns {{ error: string; results: Array<{ url: string; title: string; path: string; snippet: string }> }}
 */
function parseSearch(j) {
  if (typeof j !== "object" || j === null) return { error: "", results: [] };
  const error = "error" in j && typeof j.error === "string" ? j.error : "";
  /** @type {unknown[]} */
  const list = "results" in j && Array.isArray(j.results) ? j.results : [];
  const results = [];
  for (const x of list) {
    if (typeof x !== "object" || x === null) continue;
    const { url, title, path, snippet } = {
      url: "url" in x ? x.url : undefined,
      title: "title" in x ? x.title : undefined,
      path: "path" in x ? x.path : undefined,
      snippet: "snippet" in x ? x.snippet : undefined,
    };
    if (
      typeof url === "string" &&
      typeof title === "string" &&
      typeof path === "string" &&
      typeof snippet === "string"
    )
      results.push({ url, title, path, snippet });
  }
  return { error, results };
}

/**
 * @param {string} raw
 * @param {import("./match.js").Filters} f
 */
async function passages(raw, f) {
  passageCtl?.abort();
  const ctl = new AbortController();
  passageCtl = ctl;
  const p = new URLSearchParams({ q: f.text });
  if (f.folder !== "") p.set("folder", f.folder);
  if (f.tags.length > 0) p.set("tag", f.tags.join(","));
  if (f.type !== "") p.set("type", f.type);
  if (f.sinceMs !== 0) p.set("since", String(f.sinceMs));
  let html;
  try {
    const r = await fetch(`/_/search?${p.toString()}`, { signal: ctl.signal });
    const j = parseSearch(await r.json());
    if (j.error !== "")
      html = `<div class="pal-note">${esc(j.error)} Title matches above still work.</div>`;
    else if (j.results.length === 0)
      html = '<div class="pal-note">Nothing found inside notes.</div>';
    else
      html = j.results
        .map(
          (x) =>
            `<a class="pal-row" role="option" data-passage-row href="${esc(x.url)}"><div class="t">${esc(x.title)}</div><div class="p">${esc(x.path)}</div><div class="s">${mark(x.snippet, f.words)}</div></a>`,
        )
        .join("");
  } catch (e) {
    if (e instanceof Error && e.name === "AbortError") return;
    html =
      '<div class="pal-note">Full-text search is unavailable right now.</div>';
  }
  passageState = { q: raw, html };
  if (input.value === raw) update();
}

function paintSel() {
  for (const a of resBox.querySelectorAll(".pal-row")) {
    if (a instanceof HTMLElement)
      a.setAttribute(
        "aria-selected",
        a.dataset["i"] === String(sel) ? "true" : "false",
      );
  }
  const cur = resBox.querySelector(`[data-i="${sel}"]`);
  cur?.scrollIntoView({ block: "nearest" });
}
input.addEventListener("input", () => {
  sel = 0;
  update();
});
input.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closePalette();
  else if (e.key === "ArrowDown") {
    e.preventDefault();
    sel = Math.min(rows.length - 1, sel + 1);
    paintSel();
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    sel = Math.max(0, sel - 1);
    paintSel();
  } else if (e.key === "Enter") {
    e.preventDefault();
    const url = rows.at(sel);
    if (url !== undefined && url !== "") {
      if (e.metaKey || e.ctrlKey) window.open(url, "_blank", "noopener");
      else location.href = url;
    } else if (input.value.trim() !== "")
      location.href = `/search?q=${encodeURIComponent(parseQuery(input.value).text)}`;
  }
});
resBox.addEventListener("mousemove", (e) => {
  const a = closest(e, ".pal-row");
  if (a instanceof HTMLElement && a.dataset["i"] !== String(sel)) {
    sel = Number(a.dataset["i"]);
    paintSel();
  }
});

// ---- live updates: the server says the vault changed; reload the shown page in place ----
let refreshTimer = 0;
async function refresh() {
  try {
    const r = await fetch(location.pathname + location.search, {
      cache: "no-store",
      headers: { "x-live": "1" },
    });
    const text = await r.text();
    const doc = new DOMParser().parseFromString(text, "text/html");
    const next = doc.getElementById("shell");
    const cur = document.getElementById("shell");
    if (next === null || cur === null) return;
    const wasMissing = (document.body.dataset["slug"] ?? "").startsWith(
      "__missing__",
    );
    if (wasMissing && r.ok) {
      location.reload();
      return;
    }
    if (next.innerHTML === cur.innerHTML) return;
    const y = scrollY;
    const navOpen = document.body.classList.contains("nav-open");
    cur.innerHTML = next.innerHTML;
    document.body.dataset["gen"] = doc.body.dataset["gen"] ?? "";
    document.title = doc.title;
    scrollTo(0, y);
    if (navOpen) document.body.classList.add("nav-open");
    await renderMermaid();
    observeToc();
  } catch {
    // the next change event tries again
  }
}

/** @param {unknown} data */
function generationOf(data) {
  if (typeof data !== "string") return undefined;
  /** @type {unknown} */
  const parsed = JSON.parse(data);
  if (typeof parsed === "object" && parsed !== null && "generation" in parsed)
    return parsed.generation;
  return undefined;
}

function connect() {
  const es = new EventSource("/_/events");
  es.addEventListener("change", (e) => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refresh().catch(() => undefined);
    }, 150);
    try {
      const gen = generationOf(e.data);
      if (titles !== null && gen !== titlesGen)
        loadTitles(true).catch(() => undefined);
    } catch {
      // a malformed event only skips the title refresh
    }
  });
  let wasDown = false;
  es.addEventListener("error", () => {
    wasDown = true;
  });
  es.addEventListener("open", () => {
    if (wasDown) {
      wasDown = false;
      refresh().catch(() => undefined);
      if (titles !== null) loadTitles(true).catch(() => undefined);
    }
  });
}
if ("EventSource" in window) connect();

// ---- mermaid, only on pages that have a diagram ----
/** @typedef {{ initialize: (opts: object) => void; run: (opts: { nodes: Element[] }) => Promise<void> }} Mermaid */
/** @param {unknown} v @returns {v is Mermaid} */
const isMermaid = (v) =>
  typeof v === "object" &&
  v !== null &&
  "initialize" in v &&
  typeof v.initialize === "function" &&
  "run" in v &&
  typeof v.run === "function";

const MERMAID_URL = "/_/mermaid/mermaid.esm.min.mjs";
/** @type {Mermaid | null} */
let mermaidMod = null;
async function renderMermaid() {
  const nodes = [...document.querySelectorAll("pre.mermaid")].filter(
    (n) => n instanceof HTMLElement,
  );
  if (nodes.length === 0) return;
  try {
    if (mermaidMod === null) {
      /** @type {unknown} */
      const mod = await import(MERMAID_URL);
      const def =
        typeof mod === "object" && mod !== null && "default" in mod
          ? mod.default
          : undefined;
      if (!isMermaid(def)) return;
      mermaidMod = def;
    }
    mermaidMod.initialize({
      startOnLoad: false,
      theme: isDark() ? "dark" : "default",
      securityLevel: "strict",
      fontFamily: "Inter Variable, sans-serif",
    });
    for (const n of nodes) {
      if (!n.hasAttribute("data-src")) n.dataset["src"] = n.textContent;
      n.removeAttribute("data-processed");
      n.textContent = n.getAttribute("data-src");
    }
    await mermaidMod.run({ nodes });
  } catch {
    // a diagram that fails to render stays as its source text
  }
}
renderMermaid().catch(() => undefined);

// ---- table of contents: mark the section being read ----
/** @type {IntersectionObserver | null} */
let io = null;
function observeToc() {
  io?.disconnect();
  const links = [...document.querySelectorAll(".toc a")];
  if (links.length === 0) return;
  const map = new Map(
    links.map((a) => [(a.getAttribute("href") ?? "").slice(1), a]),
  );
  const observer = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (en.isIntersecting) {
          for (const a of links) a.classList.remove("on");
          map.get(en.target.id)?.classList.add("on");
        }
      }
    },
    { rootMargin: "-10% 0px -80% 0px" },
  );
  io = observer;
  for (const id of map.keys()) {
    const el = document.getElementById(id);
    if (el !== null) observer.observe(el);
  }
}
observeToc();

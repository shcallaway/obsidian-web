import { highlight, matchTitles, parseQuery } from "/_/match.js";

const $ = (s, r = document) => r.querySelector(s);
const esc = (s) =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ],
  );
const mark = (text, words) => {
  const ranges = highlight(text, words);
  let out = "";
  let at = 0;
  for (const [a, b] of ranges) {
    out += esc(text.slice(at, a)) + "<em>" + esc(text.slice(a, b)) + "</em>";
    at = b;
  }
  return out + esc(text.slice(at));
};

// ---- navigation, theme, contents (phone) ----
document.addEventListener("click", (e) => {
  const t = e.target.closest("[data-nav]");
  if (t) document.body.classList.toggle("nav-open");
  const tt = e.target.closest("[data-theme-toggle]");
  if (tt) {
    const root = document.documentElement;
    const dark =
      root.classList.contains("dark") ||
      (!root.classList.contains("light") &&
        matchMedia("(prefers-color-scheme: dark)").matches);
    root.classList.remove("dark", "light");
    root.classList.add(dark ? "light" : "dark");
    try {
      localStorage.setItem("theme", dark ? "light" : "dark");
    } catch {}
    renderMermaid();
  }
  const tc = e.target.closest("[data-toc]");
  if (tc) {
    const toc = $(".toc");
    if (toc) {
      toc.style.cssText =
        "display:block;position:fixed;inset:3.25rem 0 0 0;z-index:25;background:var(--background);padding:1rem 1.25rem;overflow:auto";
      toc.onclick = () => (toc.style.cssText = "");
    }
  }
  if (e.target.closest("[data-open-palette]")) openPalette();
  const link = e.target.closest("a[href^='#']");
  if (link) document.body.classList.remove("nav-open");
});
addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
    e.preventDefault();
    openPalette();
  } else if (
    e.key === "/" &&
    !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement.tagName) &&
    !document.activeElement.isContentEditable
  ) {
    e.preventDefault();
    openPalette();
  }
});

// ---- palette ----
const pal = $("#pal");
const scrim = $("#pal-scrim");
const input = $("#pal-input");
const resBox = $("#pal-res");
const chipBox = $("#pal-filters");
let titles = null;
let titlesGen = -1;
let loading = null;
let rows = [];
let sel = 0;
let passageTimer = 0;
let passageCtl = null;
let passageState = { q: "", html: "", note: "" };

async function loadTitles(force) {
  if (titles && !force) return titles;
  loading ??= fetch("/_/titles.json", { cache: "no-cache" })
    .then((r) => r.json())
    .then((j) => {
      titles = j.items;
      titlesGen = j.gen;
      return titles;
    })
    .finally(() => (loading = null));
  return loading;
}
addEventListener("load", () => setTimeout(() => loadTitles(), 1200));

function openPalette() {
  pal.classList.add("open");
  scrim.classList.add("open");
  document.body.classList.remove("nav-open");
  input.focus();
  input.select();
  loadTitles().then(update);
  update();
}
function closePalette() {
  pal.classList.remove("open");
  scrim.classList.remove("open");
}
scrim.addEventListener("click", closePalette);
$("#pal-close").addEventListener("click", closePalette);

function update() {
  const raw = input.value;
  const f = parseQuery(raw);
  chipBox.innerHTML = f.chips
    .map(
      (c, i) =>
        `<button type="button" class="chip" data-chip="${i}">${esc(c.label)} <span aria-hidden="true">×</span></button>`,
    )
    .join("");
  chipBox.onclick = (e) => {
    const b = e.target.closest("[data-chip]");
    if (!b) return;
    const tok = f.chips[Number(b.dataset.chip)].tok;
    input.value = raw
      .split(/\s+/)
      .filter((x) => x !== tok)
      .join(" ");
    update();
    input.focus();
  };
  const t0 = performance.now();
  const matches = titles ? matchTitles(titles, f, 8) : [];
  const ms = performance.now() - t0;
  if (matches.length && raw) window.__titleMs = ms;
  const html = [];
  const hasQuery = f.words.length > 0 || f.chips.length > 0;
  html.push(`<div class="pal-grp">${hasQuery ? "Notes" : "Recent"}</div>`);
  if (!titles) html.push('<div class="pal-note">Loading notes…</div>');
  else if (matches.length === 0)
    html.push('<div class="pal-note">No note titles match.</div>');
  rows = [];
  for (const m of matches) {
    const [title, url, folder] = m.item;
    rows.push(url);
    html.push(
      `<a class="pal-row" role="option" href="${esc(url)}" data-i="${rows.length - 1}"><div class="t">${mark(title, f.words)}${m.alias ? `<span class="al">${mark(m.alias, f.words)}</span>` : ""}</div><div class="p">${esc(folder || "Vault root")}</div></a>`,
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
    passageTimer = setTimeout(() => passages(raw, f), 150);
}

function indexPassageRows() {
  resBox.querySelectorAll("[data-passage-row]").forEach((a) => {
    a.dataset.i = String(rows.length);
    rows.push(a.getAttribute("href"));
  });
}

async function passages(raw, f) {
  passageCtl?.abort();
  passageCtl = new AbortController();
  const p = new URLSearchParams({ q: f.text });
  if (f.folder) p.set("folder", f.folder);
  if (f.tags.length) p.set("tag", f.tags.join(","));
  if (f.type) p.set("type", f.type);
  if (f.sinceMs) p.set("since", String(f.sinceMs));
  let html;
  try {
    const r = await fetch(`/_/search?${p}`, { signal: passageCtl.signal });
    const j = await r.json();
    if (j.error)
      html = `<div class="pal-note">${esc(j.error)} Title matches above still work.</div>`;
    else if (!j.results.length)
      html = '<div class="pal-note">Nothing found inside notes.</div>';
    else
      html = j.results
        .map(
          (x) =>
            `<a class="pal-row" role="option" data-passage-row href="${esc(x.url)}"><div class="t">${esc(x.title)}</div><div class="p">${esc(x.path)}</div><div class="s">${mark(x.snippet, f.words)}</div></a>`,
        )
        .join("");
  } catch (e) {
    if (e.name === "AbortError") return;
    html =
      '<div class="pal-note">Full-text search is unavailable right now.</div>';
  }
  passageState = { q: raw, html };
  if (input.value === raw) update();
}

function paintSel() {
  resBox
    .querySelectorAll(".pal-row")
    .forEach((a) =>
      a.setAttribute(
        "aria-selected",
        a.dataset.i === String(sel) ? "true" : "false",
      ),
    );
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
    const url = rows[sel];
    if (url) {
      if (e.metaKey || e.ctrlKey) window.open(url, "_blank", "noopener");
      else location.href = url;
    } else if (input.value.trim())
      location.href = `/search?q=${encodeURIComponent(parseQuery(input.value).text)}`;
  }
});
resBox.addEventListener("mousemove", (e) => {
  const a = e.target.closest(".pal-row");
  if (a && a.dataset.i !== String(sel)) {
    sel = Number(a.dataset.i);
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
    if (!next || !cur) return;
    const wasMissing = (document.body.dataset.slug || "").startsWith(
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
    document.body.dataset.gen = doc.body.dataset.gen || "";
    document.title = doc.title;
    scrollTo(0, y);
    if (navOpen) document.body.classList.add("nav-open");
    renderMermaid();
    observeToc();
  } catch {}
}
function connect() {
  const es = new EventSource("/_/events");
  es.addEventListener("change", (e) => {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(refresh, 150);
    try {
      const gen = JSON.parse(e.data).generation;
      if (titles && gen !== titlesGen) loadTitles(true);
    } catch {}
  });
  let wasDown = false;
  es.onerror = () => (wasDown = true);
  es.onopen = () => {
    if (wasDown) {
      wasDown = false;
      refresh();
      if (titles) loadTitles(true);
    }
  };
}
if ("EventSource" in window) connect();

// ---- mermaid, only on pages that have a diagram ----
let mermaidMod = null;
async function renderMermaid() {
  const nodes = [...document.querySelectorAll("pre.mermaid")];
  if (!nodes.length) return;
  try {
    mermaidMod ??= (await import("/_/mermaid/mermaid.esm.min.mjs")).default;
    const dark =
      document.documentElement.classList.contains("dark") ||
      (!document.documentElement.classList.contains("light") &&
        matchMedia("(prefers-color-scheme: dark)").matches);
    mermaidMod.initialize({
      startOnLoad: false,
      theme: dark ? "dark" : "default",
      securityLevel: "strict",
      fontFamily: "Inter Variable, sans-serif",
    });
    for (const n of nodes) {
      if (!n.dataset.src) n.dataset.src = n.textContent;
      n.removeAttribute("data-processed");
      n.textContent = n.dataset.src;
    }
    await mermaidMod.run({ nodes });
  } catch {}
}
renderMermaid();

// ---- table of contents: mark the section being read ----
let io = null;
function observeToc() {
  io?.disconnect();
  const links = [...document.querySelectorAll(".toc a")];
  if (!links.length) return;
  const map = new Map(links.map((a) => [a.getAttribute("href").slice(1), a]));
  io = new IntersectionObserver(
    (entries) => {
      for (const en of entries) {
        if (en.isIntersecting) {
          links.forEach((a) => a.classList.remove("on"));
          map.get(en.target.id)?.classList.add("on");
        }
      }
    },
    { rootMargin: "-10% 0px -80% 0px" },
  );
  for (const id of map.keys()) {
    const el = document.getElementById(id);
    if (el) io.observe(el);
  }
}
observeToc();

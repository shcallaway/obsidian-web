// Title and alias matching for the palette. Runs in the browser on every keystroke and in Node for
// the latency self-test, so it is plain JS with no dependencies.
// item: [title, url, folder, mtimeMs, type, aliases[], tags[]]

export function parseQuery(raw) {
  const f = {
    tags: [],
    folder: "",
    type: "",
    sinceMs: 0,
    words: [],
    chips: [],
  };
  for (const tok of raw.split(/\s+/).filter(Boolean)) {
    let m;
    if (tok.length > 1 && tok[0] === "#") {
      f.tags.push(tok.slice(1).toLowerCase());
      f.chips.push({ label: tok, tok });
    } else if (tok.length > 1 && tok[0] === "/") {
      f.folder = tok.slice(1).toLowerCase();
      f.chips.push({ label: tok, tok });
    } else if ((m = /^type:(.+)$/i.exec(tok))) {
      f.type = m[1].toLowerCase();
      f.chips.push({ label: tok, tok });
    } else if ((m = /^edited:(\d+)([dwmy])$/i.exec(tok))) {
      const n = Number(m[1]);
      const day = 86400000;
      f.sinceMs =
        Date.now() -
        n * day * { d: 1, w: 7, m: 30, y: 365 }[m[2].toLowerCase()];
      f.chips.push({ label: `edited ${n}${m[2].toLowerCase()}`, tok });
    } else f.words.push(tok.toLowerCase());
  }
  f.text = f.words.join(" ");
  return f;
}

function wordScore(hay, w) {
  const i = hay.indexOf(w);
  if (i === -1) return 0;
  if (i === 0) return 3;
  const prev = hay[i - 1];
  return prev === " " ||
    prev === "-" ||
    prev === "/" ||
    prev === "_" ||
    prev === "("
    ? 2
    : 1;
}

export function passes(item, f) {
  if (f.sinceMs && item[3] < f.sinceMs) return false;
  if (f.type && (item[4] || "").toLowerCase() !== f.type) return false;
  if (f.folder) {
    const folder = (item[2] || "").toLowerCase();
    if (!(
      folder === f.folder ||
      folder.startsWith(`${f.folder}/`) ||
      folder.split("/").pop() === f.folder
    ))
      return false;
  }
  for (const t of f.tags) {
    if (!item[6].some((x) => x === t || x.startsWith(`${t}/`))) return false;
  }
  return true;
}

/** Returns up to `limit` items best first: { item, score, alias } (alias set when an alias matched). */
export function matchTitles(items, f, limit = 8) {
  const out = [];
  const words = f.words;
  if (words.length === 0) {
    for (const item of items)
      if (passes(item, f)) out.push({ item, score: item[3], alias: "" });
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }
  const q = words.join(" ");
  for (const item of items) {
    if (!passes(item, f)) continue;
    const title = item[0].toLowerCase();
    let best = 0;
    let alias = "";
    const score = (hay, mult) => {
      let total = 0;
      for (const w of words) {
        const s = wordScore(hay, w);
        if (!s) return 0;
        total += s;
      }
      let s = total * 100;
      if (hay === q) s += 5000;
      else if (hay.startsWith(q)) s += 2500;
      else if (hay.includes(q)) s += 1200;
      return s * mult - hay.length * 0.01;
    };
    best = score(title, 1);
    const titleHit = best > 0;
    for (const a of item[5]) {
      const s = score(a.toLowerCase(), 0.95);
      if (s > best) {
        best = s;
        if (!titleHit) alias = a;
      }
    }
    if (best === 0) {
      const s = score(`${title} ${(item[2] || "").toLowerCase()}`, 0.4);
      best = s;
    }
    if (best > 0) out.push({ item, score: best, alias });
  }
  out.sort((a, b) => b.score - a.score || b.item[3] - a.item[3]);
  return out.slice(0, limit);
}

export function highlight(text, words) {
  const lower = text.toLowerCase();
  const ranges = [];
  for (const w of words) {
    if (!w) continue;
    let i = lower.indexOf(w);
    while (i !== -1) {
      ranges.push([i, i + w.length]);
      i = lower.indexOf(w, i + w.length);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
    else merged.push([...r]);
  }
  return merged;
}

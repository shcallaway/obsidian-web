// Title and alias matching for the palette. Runs in the browser on every keystroke and in Node for
// the latency self-test, so it is plain JS with no dependencies.
// item: [title, url, folder, mtimeMs, type, aliases[], tags[]]

/** @typedef {[string, string, string, number, string, string[], string[]]} Item */
/** @typedef {{ label: string; tok: string }} Chip */
/**
 * @typedef {object} Filters
 * @property {string[]} tags
 * @property {string} folder
 * @property {string} type
 * @property {number} sinceMs
 * @property {string[]} words
 * @property {Chip[]} chips
 * @property {string} text
 */

/** @type {Record<string, number>} */
const UNIT_DAYS = { d: 1, w: 7, m: 30, y: 365 };

/**
 * @param {string} raw
 * @returns {Filters}
 */
export function parseQuery(raw) {
  /** @type {Filters} */
  const f = {
    tags: [],
    folder: "",
    type: "",
    sinceMs: 0,
    words: [],
    chips: [],
    text: "",
  };
  for (const tok of raw.split(/\s+/).filter((t) => t !== "")) {
    const typeMatch = /^type:(.+)$/i.exec(tok);
    const editedMatch = /^edited:(\d+)([dwmy])$/i.exec(tok);
    if (tok.length > 1 && tok.startsWith("#")) {
      f.tags.push(tok.slice(1).toLowerCase());
      f.chips.push({ label: tok, tok });
    } else if (tok.length > 1 && tok.startsWith("/")) {
      f.folder = tok.slice(1).toLowerCase();
      f.chips.push({ label: tok, tok });
    } else if (typeMatch !== null) {
      f.type = (typeMatch[1] ?? "").toLowerCase();
      f.chips.push({ label: tok, tok });
    } else if (editedMatch !== null) {
      const n = Number(editedMatch[1]);
      const unit = (editedMatch[2] ?? "d").toLowerCase();
      const day = 86400000;
      f.sinceMs = Date.now() - n * day * (UNIT_DAYS[unit] ?? 1);
      f.chips.push({ label: `edited ${n}${unit}`, tok });
    } else f.words.push(tok.toLowerCase());
  }
  f.text = f.words.join(" ");
  return f;
}

/**
 * @param {string} hay
 * @param {string} w
 */
function wordScore(hay, w) {
  const i = hay.indexOf(w);
  if (i === -1) return 0;
  if (i === 0) return 3;
  const prev = hay[i - 1];
  const boundary =
    prev === " " ||
    prev === "-" ||
    prev === "/" ||
    prev === "_" ||
    prev === "(";
  return boundary ? 2 : 1;
}

/**
 * @param {Item} item
 * @param {Filters} f
 */
export function passes(item, f) {
  if (f.sinceMs > 0 && item[3] < f.sinceMs) return false;
  if (f.type !== "" && item[4].toLowerCase() !== f.type) return false;
  if (f.folder !== "") {
    const folder = item[2].toLowerCase();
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

/**
 * Returns up to `limit` items best first: { item, score, alias } (alias set when an alias matched).
 * @param {Item[]} items
 * @param {Filters} f
 * @param {number} [limit]
 * @returns {Array<{ item: Item; score: number; alias: string }>}
 */
export function matchTitles(items, f, limit = 8) {
  /** @type {Array<{ item: Item; score: number; alias: string }>} */
  const out = [];
  const words = f.words;
  if (words.length === 0) {
    for (const item of items)
      if (passes(item, f)) out.push({ item, score: item[3], alias: "" });
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, limit);
  }
  const q = words.join(" ");
  /**
   * @param {string} hay
   * @param {number} mult
   */
  const score = (hay, mult) => {
    let total = 0;
    for (const w of words) {
      const s = wordScore(hay, w);
      if (s === 0) return 0;
      total += s;
    }
    let s = total * 100;
    if (hay === q) s += 5000;
    else if (hay.startsWith(q)) s += 2500;
    else if (hay.includes(q)) s += 1200;
    return s * mult - hay.length * 0.01;
  };
  for (const item of items) {
    if (!passes(item, f)) continue;
    const title = item[0].toLowerCase();
    let best = score(title, 1);
    let alias = "";
    const titleHit = best > 0;
    for (const a of item[5]) {
      const s = score(a.toLowerCase(), 0.95);
      if (s > best) {
        best = s;
        if (!titleHit) alias = a;
      }
    }
    if (best === 0) best = score(`${title} ${item[2].toLowerCase()}`, 0.4);
    if (best > 0) out.push({ item, score: best, alias });
  }
  out.sort((a, b) => b.score - a.score || b.item[3] - a.item[3]);
  return out.slice(0, limit);
}

/**
 * @param {string} text
 * @param {string[]} words
 * @returns {Array<[number, number]>}
 */
export function highlight(text, words) {
  const lower = text.toLowerCase();
  /** @type {Array<[number, number]>} */
  const ranges = [];
  for (const w of words) {
    if (w === "") continue;
    let i = lower.indexOf(w);
    while (i !== -1) {
      ranges.push([i, i + w.length]);
      i = lower.indexOf(w, i + w.length);
    }
  }
  ranges.sort((a, b) => a[0] - b[0]);
  /** @type {Array<[number, number]>} */
  const merged = [];
  for (const r of ranges) {
    const last = merged[merged.length - 1];
    if (last !== undefined && r[0] <= last[1])
      last[1] = Math.max(last[1], r[1]);
    else merged.push([r[0], r[1]]);
  }
  return merged;
}

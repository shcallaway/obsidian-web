// Obsidian syntax rules shared by the indexer and the renderer, so both read a note the same way:
// wikilinks and embeds, inline tags, ==highlights==, %%comments%% and ^block ids.

export type Token =
  | { t: "text"; v: string }
  | {
      t: "link";
      embed: boolean;
      target: string;
      anchor: string;
      label: string;
      raw: string;
    }
  | { t: "tag"; v: string }
  | { t: "hl"; v: string };

// [[target#anchor|label]] and ![[...]]; ==highlight==; #tag (start of text or after a space or
// opening punctuation, at least one non-digit, no URL fragments or html entities).
const TOKEN_RE =
  /(!?)\[\[([^\]\n]+?)\]\]|==([^=\s](?:[^=\n]*?[^=\s])?)==|(^|[\s([{,;>])#((?:[\p{L}\p{N}_\-/]*[\p{L}_\-/][\p{L}\p{N}_\-/]*))/gu;

export function splitWikilink(inner: string): {
  target: string;
  anchor: string;
  label: string;
} {
  // `\|` can survive inside table cells that were not unescaped.
  const text = inner.replace(/\\\|/g, "|");
  const bar = text.indexOf("|");
  const left = bar === -1 ? text : text.slice(0, bar);
  const label = bar === -1 ? "" : text.slice(bar + 1).trim();
  const hash = left.indexOf("#");
  const target = (hash === -1 ? left : left.slice(0, hash)).trim();
  const anchor = hash === -1 ? "" : left.slice(hash + 1).trim();
  return { target, anchor, label };
}

export function tokenize(text: string): Token[] {
  const out: Token[] = [];
  let last = 0;
  TOKEN_RE.lastIndex = 0;
  for (let m = TOKEN_RE.exec(text); m; m = TOKEN_RE.exec(text)) {
    if (m[2] !== undefined) {
      if (m.index > last) out.push({ t: "text", v: text.slice(last, m.index) });
      out.push({
        t: "link",
        embed: m[1] === "!",
        raw: m[0],
        ...splitWikilink(m[2]),
      });
      last = m.index + m[0].length;
    } else if (m[3] !== undefined) {
      if (m.index > last) out.push({ t: "text", v: text.slice(last, m.index) });
      out.push({ t: "hl", v: m[3] });
      last = m.index + m[0].length;
    } else if (m[5] !== undefined) {
      const lead = m[4] ?? "";
      const start = m.index + lead.length;
      if (start > last) out.push({ t: "text", v: text.slice(last, start) });
      out.push({ t: "tag", v: m[5].replace(/\/+$/, "") });
      last = m.index + m[0].length;
    }
  }
  if (last < text.length) out.push({ t: "text", v: text.slice(last) });
  return out;
}

/** Removes %%comments%% (inline and block) outside fenced code. */
export function stripComments(src: string): string {
  if (!src.includes("%%")) return src;
  const lines = src.split("\n");
  const out: string[] = [];
  let fence: string | null = null;
  let inComment = false;
  for (const line of lines) {
    const fenceChar = /^\s{0,3}(`{3,}|~{3,})/.exec(line)?.[1]?.[0];
    if (!inComment && fenceChar !== undefined) {
      if (fence === null) fence = fenceChar;
      else if (fenceChar === fence) fence = null;
      out.push(line);
      continue;
    }
    if (fence !== null) {
      out.push(line);
      continue;
    }
    let rest = line;
    let kept = "";
    while (rest.length > 0) {
      if (inComment) {
        const end = rest.indexOf("%%");
        if (end === -1) {
          rest = "";
        } else {
          inComment = false;
          rest = rest.slice(end + 2);
        }
      } else {
        const start = rest.indexOf("%%");
        if (start === -1) {
          kept += rest;
          rest = "";
        } else {
          kept += rest.slice(0, start);
          inComment = true;
          rest = rest.slice(start + 2);
        }
      }
    }
    if (kept.trim() !== "" || line.trim() === "") out.push(kept);
    else if (!inComment && line.includes("%%")) out.push("");
  }
  return out.join("\n");
}

const CALLOUT_RE = /^\[!([A-Za-z0-9_-]+)\]([+-]?)[ \t]*(.*)$/;
export function parseCalloutHead(
  firstLine: string,
): { type: string; fold: string; title: string } | null {
  const m = CALLOUT_RE.exec(firstLine);
  if (!m) return null;
  return {
    type: (m[1] ?? "").toLowerCase(),
    fold: m[2] ?? "",
    title: (m[3] ?? "").trim(),
  };
}

export type Tone = "info" | "success" | "warning" | "danger" | "neutral";
const CALLOUTS: Record<
  string,
  { tone: Tone; icon: string; canonical: string }
> = {};
function reg(names: string[], tone: Tone, icon: string) {
  for (const n of names) CALLOUTS[n] = { tone, icon, canonical: names[0] ?? n };
}
reg(["note"], "info", "pencil");
reg(["abstract", "summary", "tldr"], "info", "list");
reg(["info"], "info", "info");
reg(["todo"], "info", "check");
reg(["tip", "hint", "important"], "success", "flame");
reg(["success", "check", "done"], "success", "check");
reg(["question", "help", "faq"], "warning", "help");
reg(["warning", "caution", "attention"], "warning", "alert");
reg(["failure", "fail", "missing"], "danger", "x");
reg(["danger", "error"], "danger", "zap");
reg(["bug"], "danger", "bug");
reg(["example"], "neutral", "list");
reg(["quote", "cite"], "neutral", "quote");

export function calloutKind(type: string) {
  return (
    CALLOUTS[type] ?? {
      tone: "info" as Tone,
      icon: "pencil",
      canonical: "note",
    }
  );
}

export const IMAGE_EXT = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "svg",
  "webp",
  "avif",
  "bmp",
  "ico",
]);
export const AUDIO_EXT = new Set([
  "mp3",
  "wav",
  "m4a",
  "ogg",
  "flac",
  "3gp",
  "webm-audio",
]);
export const VIDEO_EXT = new Set(["mp4", "webm", "ogv", "mov", "mkv"]);

export function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,6})$/.exec(name);
  return (m?.[1] ?? "").toLowerCase();
}

/** `^block-id` at the end of a line of text. */
export const BLOCK_ID_RE = /(?:^|\s)\^([A-Za-z0-9-]+)\s*$/;

export function sizeFromLabel(label: string): {
  width?: number;
  height?: number | undefined;
} {
  const m = /^(\d+)(?:x(\d+))?$/.exec(label.trim());
  if (!m) return {};
  return {
    width: Number(m[1]),
    height: m[2] !== undefined && m[2] !== "" ? Number(m[2]) : undefined,
  };
}

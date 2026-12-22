// Parses one note: frontmatter, headings, tags, links and block ids. The vault index is built from these.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import {
  slugHeading,
  slugifyFilePath as slugify,
  simplifySlug,
} from "@quartz-community/utils";
import type { FilePath } from "@quartz-community/utils";
import { toString as mdText } from "mdast-util-to-string";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { parse as yamlParse } from "yaml";
import { z } from "zod";

import { isRecord } from "./guards.ts";
import { BLOCK_ID_RE, stripComments, tokenize } from "./obsidian.ts";

interface Heading {
  depth: number;
  text: string;
  id: string;
}
export interface LinkRef {
  target: string; // raw target (no anchor, no label)
  anchor: string;
  embed: boolean;
  md?: boolean | undefined; // markdown-style link
}
export interface Note {
  path: string; // vault-relative, with .md
  slug: string; // Quartz full slug (no extension)
  title: string;
  aliases: string[];
  tags: string[]; // normalised, without '#'
  props: Record<string, unknown>;
  headings: Heading[];
  blocks: string[];
  links: LinkRef[];
  mtimeMs: number;
  size: number;
  created: number | null;
  modified: number | null;
  type: string;
  status: string;
}
export interface Asset {
  path: string;
  slug: string; // with extension
  mtimeMs: number;
  size: number;
}

// The cached index is only valid for the code that wrote it: any change to the parser invalidates it.
export const PARSER_VERSION = createHash("sha1")
  .update(readFileSync(new URL(import.meta.url)))
  .update(readFileSync(new URL("./obsidian.ts", import.meta.url)))
  .digest("hex")
  .slice(0, 12);
// slugifyFilePath takes a branded `FilePath` but handles any string at runtime (no extension, dot files);
// the package has no total constructor for the brand, so this guard stands in for one.
const acceptAsFilePath = (p: string): p is FilePath => p.length >= 0;
export function fileSlug(p: string): string {
  if (acceptAsFilePath(p)) return slugify(p);
  return p;
}
export const urlOf = (slug: string): string => {
  const simple = simplifySlug(slug);
  return simple === "/"
    ? "/"
    : `/${simple.split("/").map(encodeURIComponent).join("/")}`;
};

const parser = unified().use(remarkParse).use(remarkGfm);

export function splitFrontmatter(src: string): {
  fm: Record<string, unknown>;
  body: string;
  bad: boolean;
} {
  if (!src.startsWith("---")) return { fm: {}, body: src, bad: false };
  const m =
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(src);
  if (!m) return { fm: {}, body: src, bad: false };
  const body = src.slice(m[0].length);
  try {
    const parsed: unknown = yamlParse(m[1] ?? "", {
      strict: false,
      schema: "core",
    });
    if (isRecord(parsed)) return { fm: parsed, body, bad: false };
    return { fm: {}, body, bad: false };
  } catch {
    return { fm: {}, body, bad: true };
  }
}

export const hashPath = (p: string): string =>
  createHash("sha256").update(p).digest("hex").slice(0, 10);

function toStringList(v: unknown): string[] {
  if (v === null || v === undefined) return [];
  if (Array.isArray(v)) {
    const items: unknown[] = v;
    return items.flatMap(toStringList);
  }
  if (typeof v === "string")
    return v
      .split(/[,\n]/)
      .map((s) => s.trim())
      .filter((s) => s !== "");
  return typeof v === "number" || typeof v === "boolean" ? [String(v)] : [];
}
function normTag(t: string): string {
  return t.replace(/^#/, "").replace(/\/+$/, "").trim();
}
function parseDate(v: unknown): number | null {
  if (v instanceof Date) {
    const t = v.getTime();
    if (Number.isNaN(t)) return null;
    return t % 86_400_000 === 0 ? t + 20 * 3_600_000 : t; // a bare date (midnight UTC) is a calendar day
  }
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v.trim())) {
    // A date without a time is a calendar day: pin it to the afternoon UTC so it shows as that day in the US.
    const [y, m, d] = v.trim().split("-").map(Number);
    return Date.UTC(y ?? 0, (m ?? 1) - 1, d ?? 1, 20, 0, 0);
  }
  if (typeof v === "string" || typeof v === "number") {
    const t = new Date(v).getTime();
    return Number.isNaN(t) ? null : t;
  }
  return null;
}

function frontmatterType(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v)) {
    const first: unknown = v[0];
    return typeof first === "string" ? first : "";
  }
  return "";
}

export function parseNote(
  path: string,
  src: string,
  mtimeMs: number,
  size: number,
): Note {
  const { fm, body } = splitFrontmatter(src);
  const tree = parser.parse(stripComments(body));
  const links: LinkRef[] = [];
  const tags = new Set<string>();
  const headings: Heading[] = [];
  const blocks: string[] = [];
  const idCount = new Map<string, number>();
  const pushLink = (
    target: string,
    anchor: string,
    embed: boolean,
    md = false,
  ) => links.push({ target, anchor, embed, md });
  const scanText = (text: string) => {
    for (const tok of tokenize(text)) {
      if (tok.t === "link") pushLink(tok.target, tok.anchor, tok.embed);
      else if (tok.t === "tag") tags.add(tok.v);
    }
  };
  visit(tree, (node, _i, parent) => {
    if (node.type === "heading") {
      const text = mdText(node);
      const base = slugHeading(text);
      const n = idCount.get(base) ?? 0;
      idCount.set(base, n + 1);
      headings.push({
        depth: node.depth,
        text,
        id: n === 0 ? base : `${base}-${n}`,
      });
    } else if (node.type === "text") {
      if (parent?.type !== "link") scanText(node.value); // `[#tag]` parses as a link reference, and is still a tag
      const blockId = BLOCK_ID_RE.exec(node.value)?.[1];
      if (
        blockId !== undefined &&
        parent !== undefined &&
        (parent.type === "paragraph" || parent.type === "tableCell")
      ) {
        const last = parent.children[parent.children.length - 1];
        if (last === node) blocks.push(blockId.toLowerCase());
      }
    } else if (node.type === "link") {
      const url = node.url;
      if (
        url !== "" &&
        !/^[a-z][a-z0-9+.-]*:/i.test(url) &&
        !url.startsWith("#") &&
        !url.startsWith("//")
      ) {
        const hash = url.indexOf("#");
        const target = hash === -1 ? url : url.slice(0, hash);
        pushLink(
          safeDecode(target),
          hash === -1 ? "" : safeDecode(url.slice(hash + 1)),
          false,
          true,
        );
      }
    } else if (node.type === "image") {
      const url = node.url;
      if (
        url !== "" &&
        !/^[a-z][a-z0-9+.-]*:/i.test(url) &&
        !url.startsWith("//")
      )
        pushLink(safeDecode(url), "", true, true);
    }
  });
  // Wikilinks in properties (`related: "[[Other]]"`) are links and backlinks in Obsidian too.
  const fmRaw =
    /^---[ \t]*\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)[ \t]*(?:\r?\n|$)/.exec(
      src,
    )?.[1];
  if (fmRaw?.includes("[[") === true)
    for (const tok of tokenize(fmRaw))
      if (tok.t === "link" && !tok.embed)
        pushLink(tok.target, tok.anchor, false);
  // Frontmatter tags: list or string.
  for (const t of toStringList(fm.tags ?? fm.tag))
    if (normTag(t) !== "") tags.add(normTag(t));
  const base = basename(path, ".md");
  let fallback = base;
  if (base.toLowerCase() === "index") {
    // A folder note reads as its first heading, else its folder's name.
    const h1 = headings.find((h) => h.depth === 1)?.text;
    if (h1 !== undefined && h1 !== "") fallback = h1;
    else fallback = path.includes("/") ? basename(dirname(path)) : "Home";
  }
  const title =
    typeof fm.title === "string" && fm.title.trim() !== ""
      ? fm.title.trim()
      : fallback;
  const created = parseDate(fm.created ?? fm.date ?? fm["date created"]);
  const modified = parseDate(fm.modified ?? fm.updated ?? fm["date modified"]);
  const type = frontmatterType(fm.type);
  const status = typeof fm.status === "string" ? fm.status : "";
  return {
    path,
    slug: fileSlug(path),
    title,
    aliases: toStringList(fm.aliases ?? fm.alias),
    tags: [...tags],
    props: fm,
    headings,
    blocks,
    links,
    mtimeMs,
    size,
    created,
    modified,
    type,
    status,
  };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

const NoteSchema = z.object({
  path: z.string(),
  slug: z.string(),
  title: z.string(),
  aliases: z.array(z.string()),
  tags: z.array(z.string()),
  props: z.record(z.string(), z.unknown()),
  headings: z.array(
    z.object({ depth: z.number(), text: z.string(), id: z.string() }),
  ),
  blocks: z.array(z.string()),
  links: z.array(
    z.object({
      target: z.string(),
      anchor: z.string(),
      embed: z.boolean(),
      md: z.boolean().optional(),
    }),
  ),
  mtimeMs: z.number(),
  size: z.number(),
  created: z.number().nullable(),
  modified: z.number().nullable(),
  type: z.string(),
  status: z.string(),
});

// The on-disk index snapshot; a file that does not match is dropped and costs a full read.
export const Snapshot = z.object({
  v: z.string(),
  notes: z.array(z.object({ m: z.number(), s: z.number(), note: NoteSchema })),
});

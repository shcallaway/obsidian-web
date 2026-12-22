import { readFileSync } from "node:fs";
import { join } from "node:path";

// Markdown to HTML with Obsidian's syntax: wikilinks and embeds (notes, headings, blocks, images,
// pdf, audio, video), callouts, inline tags, highlights, block ids, hidden comments. Raw HTML in a
// note is sanitised; everything this module generates is trusted markup.
import { slugHeading, HeadingSlugger, slugTag } from "@quartz-community/utils";
import type { Element, Root as HRoot } from "hast";
import type {
  Blockquote,
  Html,
  Paragraph,
  PhrasingContent,
  Root,
  RootContent,
  Text,
} from "mdast";
import { toString as mdText } from "mdast-util-to-string";
import rehypeParse from "rehype-parse";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import rehypeStringify from "rehype-stringify";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import remarkRehype from "remark-rehype";
import { createHighlighter } from "shiki";
import type { Highlighter } from "shiki";
import { unified } from "unified";
import { visit } from "unist-util-visit";
import { VFile } from "vfile";

import {
  AUDIO_EXT,
  BLOCK_ID_RE,
  IMAGE_EXT,
  VIDEO_EXT,
  calloutKind,
  extOf,
  parseCalloutHead,
  sizeFromLabel,
  stripComments,
  tokenize,
} from "./obsidian.ts";
import { urlOf, splitFrontmatter } from "./vault-parse.ts";
import type { Note } from "./vault-parse.ts";
import type { Vault } from "./vault.ts";

export interface RenderCtx {
  vault: Vault;
  note: Note;
  depth: number;
  stack: string[];
  deps: Set<string>; // vault paths of embedded notes
  toc: Array<{ depth: number; text: string; id: string }>;
  mermaid: boolean;
}
export interface Rendered {
  html: string;
  toc: RenderCtx["toc"];
  deps: string[];
  mermaid: boolean;
}

export const esc = (s: string): string =>
  s.replace(
    /[&<>"']/g,
    (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        c
      ]!,
  );

const ICONS: Record<string, string> = {
  pencil: '<path d="M12 20h9M16.5 3.5a2.1 2.1 0 013 3L7 19l-4 1 1-4z"/>',
  list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
  info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
  check: '<path d="M20 6L9 17l-5-5"/>',
  flame:
    '<path d="M8.5 14.5A2.5 2.5 0 0011 12c0-1.4-.5-2-1-3-1.1-2.1-.2-4 2-6 .5 2.5 2 4.9 4 6.5 2 1.6 3 3.5 3 5.5a7 7 0 11-14 0c0-1.2.4-2.4 1-3a2.5 2.5 0 002.5 2.5z"/>',
  help: '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 015.8 1c0 2-3 3-3 3M12 17h.01"/>',
  alert:
    '<path d="M10.3 3.9L1.8 18a2 2 0 001.7 3h17a2 2 0 001.7-3L13.7 3.9a2 2 0 00-3.4 0zM12 9v4M12 17h.01"/>',
  x: '<circle cx="12" cy="12" r="10"/><path d="M15 9l-6 6M9 9l6 6"/>',
  zap: '<path d="M13 2L3 14h9l-1 8 10-12h-9l1-8z"/>',
  bug: '<path d="M8 2l1.9 1.9M16 2l-1.9 1.9M9 7.1V6a3 3 0 016 0v1.1M12 20a6 6 0 01-6-6v-3a4 4 0 014-4h4a4 4 0 014 4v3a6 6 0 01-6 6zM12 20v-9M6.5 13H2M22 13h-4.5M6 17l-3 2M18 17l3 2M6 9L3 7M18 9l3-2"/>',
  quote:
    '<path d="M3 21c3 0 7-1 7-8V5c0-1.3-.9-2-2-2H4c-1.2 0-2 .8-2 2v6c0 1.1.8 2 2 2h4c0 2.8-1 4-4 4M15 21c3 0 7-1 7-8V5c0-1.3-.9-2-2-2h-4c-1.2 0-2 .8-2 2v6c0 1.1.8 2 2 2h4c0 2.8-1 4-4 4"/>',
};
const icon = (name: string) =>
  `<svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] ?? ICONS.pencil}</svg>`;

// ---- raw HTML sanitiser ----
const schema = {
  ...defaultSchema,
  clobberPrefix: "",
  attributes: {
    ...defaultSchema.attributes,
    "*": [
      ...(defaultSchema.attributes?.["*"] ?? []),
      "className",
      "id",
      "title",
      "lang",
      "dir",
    ],
  },
};
const sanitizer = unified()
  .use(rehypeParse, { fragment: true })
  .use(rehypeSanitize, schema)
  .use(rehypeStringify);
function sanitizeHtml(html: string): string {
  try {
    return String(sanitizer.processSync(html));
  } catch {
    return "";
  }
}

// ---- code highlighting ----
const LANGS = [
  "javascript",
  "typescript",
  "tsx",
  "jsx",
  "json",
  "jsonc",
  "yaml",
  "toml",
  "bash",
  "shellscript",
  "shell",
  "sh",
  "python",
  "go",
  "rust",
  "sql",
  "html",
  "css",
  "scss",
  "markdown",
  "diff",
  "dockerfile",
  "ini",
  "xml",
  "java",
  "c",
  "cpp",
  "csharp",
  "ruby",
  "php",
  "swift",
  "kotlin",
  "lua",
  "make",
  "graphql",
  "hcl",
  "nginx",
  "regex",
  "powershell",
  "log",
];
let highlighter: Highlighter | null = null;
export async function initRenderer(): Promise<void> {
  highlighter = await createHighlighter({
    themes: ["github-light", "github-dark"],
    langs: LANGS,
  });
}
const LANG_ALIAS: Record<string, string> = {
  js: "javascript",
  ts: "typescript",
  py: "python",
  yml: "yaml",
  zsh: "bash",
  console: "shellscript",
  terraform: "hcl",
  md: "markdown",
  rs: "rust",
  "c++": "cpp",
  "c#": "csharp",
  rb: "ruby",
  text: "",
  txt: "",
  plaintext: "",
};

function highlight(code: string, langRaw: string): string | null {
  if (!highlighter) return null;
  let lang = (LANG_ALIAS[langRaw.toLowerCase()] ?? langRaw).toLowerCase();
  if (!lang) return null;
  if (!highlighter.getLoadedLanguages().includes(lang)) return null;
  try {
    return highlighter.codeToHtml(code, {
      lang,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false,
    });
  } catch {
    lang = "";
    return null;
  }
}

// ---- processors ----
const front = unified().use(remarkParse).use(remarkGfm);
const back = unified()
  .use(remarkRehype, {
    allowDangerousHtml: true,
    footnoteLabel: "Footnotes",
    footnoteBackLabel: "Back to reference",
  })
  .use(rehypeRaw)
  .use(rehypePost)
  .use(rehypeStringify, { allowDangerousHtml: true });

function rehypePost() {
  return (tree: HRoot, file: VFile) => {
    const ctx = file.data.ctx as RenderCtx;
    const slugger = new HeadingSlugger();
    visit(tree, "element", (node: Element, index, parent) => {
      if (/^h[1-6]$/.test(node.tagName)) {
        const text = hastText(node);
        const id = slugger.slug(text);
        if (ctx.depth === 0) {
          node.properties = { ...node.properties, id };
          ctx.toc.push({ depth: Number(node.tagName[1]), text, id });
        } else {
          node.tagName = "p";
          node.properties = {
            ...node.properties,
            className: ["embed-heading"],
          };
        }
      } else if (
        node.tagName === "pre" &&
        parent &&
        typeof index === "number"
      ) {
        const code = node.children.find(
          (c): c is Element => c.type === "element" && c.tagName === "code",
        );
        if (!code) return;
        const cls = (code.properties?.className as string[] | undefined) ?? [];
        const lang = (cls.find((c) => c.startsWith("language-")) ?? "").slice(
          9,
        );
        const text = hastText(code).replace(/\n$/, "");
        if (lang === "mermaid") {
          ctx.mermaid = true;
          parent.children[index] = {
            type: "element",
            tagName: "pre",
            properties: { className: ["mermaid"] },
            children: [{ type: "text", value: text }],
          };
          return;
        }
        const hl = highlight(text, lang);
        const inner: Element["children"] = hl
          ? [{ type: "raw", value: hl } as unknown as Element]
          : [
              {
                type: "element",
                tagName: "pre",
                properties: {},
                children: [
                  {
                    type: "element",
                    tagName: "code",
                    properties: {},
                    children: [{ type: "text", value: text }],
                  },
                ],
              },
            ];
        const wrap: Element = {
          type: "element",
          tagName: "div",
          properties: { className: ["code"] },
          children: [
            ...(lang
              ? [
                  {
                    type: "element" as const,
                    tagName: "div",
                    properties: { className: ["code-lang"] },
                    children: [{ type: "text" as const, value: lang }],
                  },
                ]
              : []),
            ...inner,
          ],
        };
        parent.children[index] = wrap;
        return "skip";
      }
      return undefined;
    });
  };
}

function hastText(node: unknown): string {
  const n = node as { type: string; value?: string; children?: unknown[] };
  if (n.type === "text") return n.value ?? "";
  return (n.children ?? []).map(hastText).join("");
}

// ---- Obsidian transform on mdast ----
const text = (value: string): Text => ({ type: "text", value });
const html = (value: string): Html => ({ type: "html", value });

function anchorId(anchor: string): string {
  if (anchor.startsWith("^")) return `^${anchor.slice(1).toLowerCase()}`;
  const last = anchor.split("#").pop() ?? anchor;
  return slugHeading(last);
}

function displayName(target: string): string {
  return target.replace(/\.md$/i, "");
}

function assetUrl(slug: string): string {
  return urlOf(slug);
}

function embedFor(
  ctx: RenderCtx,
  target: string,
  anchor: string,
  label: string,
  md = false,
  alt = "",
): string {
  const res = ctx.vault.resolve(target, ctx.note.path, md);
  if (res.kind === "none")
    return `<span class="unresolved embed-missing">${esc(displayName(target) || anchor)}</span>`;
  if (res.kind === "asset" && res.asset) {
    const ext = extOf(res.asset.path);
    const src = assetUrl(res.asset.slug);
    const size = sizeFromLabel(label);
    if (IMAGE_EXT.has(ext)) {
      const dims = `${size.width ? ` width="${size.width}"` : ""}${size.height ? ` height="${size.height}"` : ""}`;
      const altText = alt || (label && !size.width ? label : "");
      return `<a class="img-link" href="${esc(src)}"><img src="${esc(src)}" alt="${esc(altText)}" loading="lazy"${dims}></a>`;
    }
    if (ext === "pdf")
      return `<iframe class="embed-pdf" src="${esc(src)}${anchor ? `#${esc(anchor)}` : ""}" title="${esc(displayName(target))}" loading="lazy"></iframe>`;
    if (AUDIO_EXT.has(ext))
      return `<audio controls preload="none" src="${esc(src)}"></audio>`;
    if (VIDEO_EXT.has(ext))
      return `<video controls preload="metadata" src="${esc(src)}"></video>`;
    return `<a class="file-link" href="${esc(src)}">${esc(res.asset.path.split("/").pop() ?? "file")}</a>`;
  }
  const note = res.note!;
  const href = urlOf(note.slug) + (anchor ? `#${anchorId(anchor)}` : "");
  if (
    ctx.depth >= 3 ||
    note.path === ctx.note.path ||
    ctx.stack.includes(note.path)
  )
    return `<a class="embed-loop" href="${esc(href)}">${esc(note.title)}</a>`;
  ctx.deps.add(note.path);
  const inner = renderEmbeddedBody(ctx, note, anchor);
  const heading =
    anchor && !anchor.startsWith("^")
      ? ` &sect; ${esc(anchor.split("#").pop() ?? "")}`
      : "";
  return `<div class="embed"><a class="embed-src" href="${esc(href)}">${esc(note.title)}${heading}</a><div class="embed-body">${inner}</div></div>`;
}

function readBody(vault: Vault, note: Note): string {
  try {
    return splitFrontmatter(readFileSync(join(vault.root, note.path), "utf8"))
      .body;
  } catch {
    return "";
  }
}

function renderEmbeddedBody(
  parent: RenderCtx,
  note: Note,
  anchor: string,
): string {
  const sub: RenderCtx = {
    vault: parent.vault,
    note,
    depth: parent.depth + 1,
    stack: [...parent.stack, parent.note.path],
    deps: parent.deps,
    toc: [],
    mermaid: false,
  };
  const tree = front.parse(stripComments(readBody(parent.vault, note))) as Root;
  let nodes = tree.children as RootContent[];
  if (anchor) nodes = selectSection(tree, anchor);
  const sectioned: Root = { type: "root", children: nodes };
  transform(sectioned, sub);
  const file = new VFile();
  file.data.ctx = sub;
  const hast = back.runSync(sectioned, file) as HRoot;
  if (sub.mermaid) parent.mermaid = true;
  return String(back.stringify(hast, file));
}

function selectSection(tree: Root, anchor: string): RootContent[] {
  const kids = tree.children;
  if (anchor.startsWith("^")) {
    const id = anchor.slice(1).toLowerCase();
    const idx = kids.findIndex((k) => endsWithBlockId(k, id));
    if (idx === -1) return [];
    const k = kids[idx]!;
    if (k.type === "list") {
      const item = k.children.find((li) =>
        endsWithBlockId(li as RootContent, id),
      );
      if (item) return [{ ...k, children: [item] } as RootContent];
    }
    return [k];
  }
  const want = slugHeading(anchor.split("#").pop() ?? anchor);
  const start = kids.findIndex(
    (k) => k.type === "heading" && slugHeading(mdText(k)) === want,
  );
  if (start === -1) return [];
  const depth = (kids[start] as { depth: number }).depth;
  let end = start + 1;
  while (
    end < kids.length &&
    !(
      kids[end]!.type === "heading" &&
      (kids[end] as { depth: number }).depth <= depth
    )
  )
    end++;
  return kids.slice(start, end);
}

function endsWithBlockId(node: RootContent, id: string): boolean {
  const own = (n: RootContent): boolean => {
    if (n.type === "paragraph" || n.type === "tableRow") {
      const m = BLOCK_ID_RE.exec(mdText(n));
      return Boolean(m) && m[1]!.toLowerCase() === id;
    }
    if (n.type === "blockquote" || n.type === "listItem" || n.type === "list") {
      const last = (n as { children: RootContent[] }).children;
      return last.some((c) => own(c));
    }
    if (n.type === "table") return false;
    return false;
  };
  return own(node);
}

function transform(tree: Root, ctx: RenderCtx): void {
  // 1. Raw HTML: sanitise once, here.
  visit(tree, "html", (node: Html) => {
    node.value = sanitizeHtml(node.value);
  });
  // 2. Callouts.
  visit(tree, "blockquote", (node: Blockquote) => {
    const first = node.children[0];
    if (!first || first.type !== "paragraph") return;
    const t0 = first.children[0];
    if (!t0 || t0.type !== "text") return;
    const nl = t0.value.indexOf("\n");
    const head = parseCalloutHead(nl === -1 ? t0.value : t0.value.slice(0, nl));
    if (!head) return;
    const kind = calloutKind(head.type);
    const title =
      head.title || head.type.charAt(0).toUpperCase() + head.type.slice(1);
    // Remove the marker line; keep the rest of the first paragraph.
    if (nl === -1) first.children.shift();
    else t0.value = t0.value.slice(nl + 1);
    const bodyChildren =
      first.children.length === 0 ? node.children.slice(1) : node.children;
    const titleNode: RootContent = html(
      `<div class="callout-title">${icon(kind.icon)}<span>${esc(title)}</span></div>`,
    );
    const body: RootContent = {
      type: "blockquote",
      children: bodyChildren,
      data: { hName: "div", hProperties: { className: ["callout-body"] } },
    } as RootContent;
    node.children = [titleNode as never, body as never];
    node.data = {
      hName: "div",
      hProperties: {
        className: ["callout"],
        "data-callout": kind.canonical,
        "data-tone": kind.tone,
        "data-type": head.type,
      },
    };
  });
  // 3. Block ids.
  const stripBlockId = (p: Paragraph): string | null => {
    const last = p.children[p.children.length - 1];
    if (!last || last.type !== "text") return null;
    const m = BLOCK_ID_RE.exec(last.value);
    if (!m) return null;
    last.value = last.value.slice(0, last.value.length - m[0].length);
    if (last.value === "") p.children.pop();
    return m[1]!.toLowerCase();
  };
  visit(tree, "paragraph", (p: Paragraph, index, parent) => {
    const id = stripBlockId(p);
    if (!id) return;
    if (
      p.children.length === 0 &&
      parent &&
      typeof index === "number" &&
      index > 0
    ) {
      const prev = parent.children[index - 1] as RootContent;
      prev.data = {
        ...prev.data,
        hProperties: {
          ...(prev.data as { hProperties?: object } | undefined)?.hProperties,
          id: `^${id}`,
        },
      };
      parent.children.splice(index, 1);
      return ["skip", index] as never;
    }
    p.data = { ...p.data, hProperties: { id: `^${id}` } };
    return undefined;
  });
  // 4. Text: wikilinks, embeds, tags, highlights. Markdown links and images.
  visit(tree, (node, index, parent) => {
    if (!parent || typeof index !== "number") return undefined;
    if (node.type === "text") {
      if (parent.type === "link" || parent.type === "linkReference")
        return undefined;
      const toks = tokenize(node.value);
      if (toks.length === 1 && toks[0]!.t === "text") return undefined;
      const out: PhrasingContent[] = [];
      for (const tok of toks) {
        if (tok.t === "text") out.push(text(tok.v));
        else if (tok.t === "hl")
          out.push({
            type: "emphasis",
            children: [text(tok.v)],
            data: { hName: "mark" },
          });
        else if (tok.t === "tag")
          out.push({
            type: "link",
            url: `/tags/${slugTag(tok.v)}`,
            children: [text(`#${tok.v}`)],
            data: { hProperties: { className: ["tag"] } },
          });
        else if (tok.embed)
          out.push(
            html(
              embedFor(ctx, tok.target, tok.anchor, tok.label),
            ) as PhrasingContent,
          );
        else out.push(wikilink(ctx, tok.target, tok.anchor, tok.label));
      }
      (parent.children as PhrasingContent[]).splice(index, 1, ...out);
      return ["skip", index + out.length] as never;
    }
    if (node.type === "link") {
      const url = node.url;
      if (/^javascript:|^data:|^vbscript:/i.test(url.trim())) {
        node.url = "";
        return undefined;
      }
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) {
        node.data = {
          ...node.data,
          hProperties: {
            className: ["external"],
            rel: ["noopener", "noreferrer", "nofollow"],
            target: "_blank",
          },
        };
        return undefined;
      }
      if (url.startsWith("#") || url === "") return undefined;
      const hash = url.indexOf("#");
      const target = safeDecode(hash === -1 ? url : url.slice(0, hash));
      const anchor = hash === -1 ? "" : safeDecode(url.slice(hash + 1));
      const res = ctx.vault.resolve(target, ctx.note.path, true);
      if (res.kind === "note" && res.note)
        node.url =
          urlOf(res.note.slug) + (anchor ? `#${anchorId(anchor)}` : "");
      else if (res.kind === "asset" && res.asset)
        node.url = assetUrl(res.asset.slug) + (anchor ? `#${anchor}` : "");
      else {
        const label = node.children;
        (parent.children as PhrasingContent[]).splice(index, 1, {
          type: "emphasis",
          children: label,
          data: {
            hName: "span",
            hProperties: {
              className: ["unresolved"],
              title: "Not created yet",
            },
          },
        });
        return ["skip", index + 1] as never;
      }
      return undefined;
    }
    if (node.type === "image") {
      const url = node.url;
      if (/^[a-z][a-z0-9+.-]*:/i.test(url) || url.startsWith("//")) {
        if (!/^https?:/i.test(url)) node.url = "";
        node.data = {
          ...node.data,
          hProperties: { loading: "lazy", referrerpolicy: "no-referrer" },
        };
        return undefined;
      }
      const hash = url.indexOf("#");
      const target = safeDecode(hash === -1 ? url : url.slice(0, hash));
      const res = ctx.vault.resolve(target, ctx.note.path, true);
      if (res.kind === "asset" && res.asset) {
        const out = html(embedFor(ctx, target, "", "", true, node.alt ?? ""));
        (parent.children as PhrasingContent[]).splice(
          index,
          1,
          out as PhrasingContent,
        );
        return ["skip", index + 1] as never;
      }
      if (res.kind === "note") {
        (parent.children as PhrasingContent[]).splice(
          index,
          1,
          html(embedFor(ctx, target, "", "", true)) as PhrasingContent,
        );
        return ["skip", index + 1] as never;
      }
      return undefined;
    }
    return undefined;
  });
  // 5. A paragraph that holds only an embed is the embed: no empty <p> around the block.
  visit(tree, "paragraph", (p: Paragraph, index, parent) => {
    if (!parent || typeof index !== "number") return undefined;
    const kids = p.children as RootContent[];
    const isBlockEmbed = (k: RootContent) =>
      k.type === "html" &&
      /^<(div class="embed"|iframe|audio|video)/.test((k as Html).value);
    const meaningful = kids.filter(
      (k) => !(k.type === "text" && k.value.trim() === ""),
    );
    if (meaningful.length > 0 && meaningful.every(isBlockEmbed)) {
      parent.children.splice(index, 1, ...(meaningful as never[]));
      return ["skip", index + meaningful.length] as never;
    }
    return undefined;
  });
}

function wikilink(
  ctx: RenderCtx,
  target: string,
  anchor: string,
  label: string,
): PhrasingContent {
  const res = ctx.vault.resolve(target, ctx.note.path);
  const shown =
    label ||
    (target
      ? displayName(target) +
        (anchor && !anchor.startsWith("^") ? ` > ${anchor}` : "")
      : anchor.startsWith("^")
        ? ctx.note.title
        : anchor);
  if (res.kind === "note" && res.note) {
    const href =
      target === ""
        ? `#${anchorId(anchor)}`
        : urlOf(res.note.slug) + (anchor ? `#${anchorId(anchor)}` : "");
    return {
      type: "link",
      url: href,
      children: [text(shown)],
      data: { hProperties: { className: ["wikilink"] } },
    };
  }
  if (res.kind === "asset" && res.asset) {
    return {
      type: "link",
      url: assetUrl(res.asset.slug),
      children: [text(label || res.asset.path.split("/").pop() || shown)],
      data: { hProperties: { className: ["wikilink", "file"] } },
    };
  }
  return {
    type: "emphasis",
    children: [text(shown)],
    data: {
      hName: "span",
      hProperties: { className: ["unresolved"], title: "Not created yet" },
    },
  };
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function renderMarkdown(
  vault: Vault,
  note: Note,
  src: string,
): Rendered {
  const { body } = splitFrontmatter(src);
  const ctx: RenderCtx = {
    vault,
    note,
    depth: 0,
    stack: [],
    deps: new Set(),
    toc: [],
    mermaid: false,
  };
  const tree = front.parse(stripComments(body)) as Root;
  // The page shows the title above the note: drop a first heading that repeats it.
  const first = tree.children[0];
  if (
    first?.type === "heading" &&
    first.depth === 1 &&
    mdText(first).trim().toLowerCase() === note.title.trim().toLowerCase()
  )
    tree.children.shift();
  transform(tree, ctx);
  const file = new VFile();
  file.data.ctx = ctx;
  const hast = back.runSync(tree, file) as HRoot;
  const out = String(back.stringify(hast, file));
  return { html: out, toc: ctx.toc, deps: [...ctx.deps], mermaid: ctx.mermaid };
}

// ---- cache ----
interface CacheEntry {
  r: Rendered;
  structure: number;
  mtimes: Map<string, number>;
}
const CACHE_MAX = 400;
const cache = new Map<string, CacheEntry>();

export function renderCached(vault: Vault, note: Note): Rendered {
  const hit = cache.get(note.path);
  if (hit && hit.structure === vault.structureVersion) {
    let ok = true;
    for (const [p, m] of hit.mtimes) {
      if ((vault.notes.get(p)?.mtimeMs ?? -1) !== m) {
        ok = false;
        break;
      }
    }
    if (ok) {
      cache.delete(note.path);
      cache.set(note.path, hit);
      return hit.r;
    }
  }
  let src = "";
  try {
    src = readFileSync(join(vault.root, note.path), "utf8");
  } catch {
    // vanished: render empty
  }
  const r = renderMarkdown(vault, note, src);
  const mtimes = new Map<string, number>([[note.path, note.mtimeMs]]);
  for (const d of r.deps) mtimes.set(d, vault.notes.get(d)?.mtimeMs ?? -1);
  cache.set(note.path, { r, structure: vault.structureVersion, mtimes });
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value as string);
  return r;
}

export function cacheSize(): number {
  return cache.size;
}

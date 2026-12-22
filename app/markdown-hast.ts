// The hast side of the renderer: code highlighting (Shiki), the mermaid hand-off, heading ids and the toc.
import { HeadingSlugger } from "@quartz-community/utils";
import type { Element, ElementContent, Root as HRoot } from "hast";
import { createHighlighter } from "shiki";
import type { Highlighter } from "shiki";
import { visit } from "unist-util-visit";
import type { VFile } from "vfile";

import type { RenderCtx } from "./markdown.ts";

declare module "vfile" {
  interface DataMap {
    ctx: RenderCtx;
  }
}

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
  if (highlighter === null) return null;
  const lang = (LANG_ALIAS[langRaw.toLowerCase()] ?? langRaw).toLowerCase();
  if (lang === "") return null;
  if (!highlighter.getLoadedLanguages().includes(lang)) return null;
  try {
    return highlighter.codeToHtml(code, {
      lang,
      themes: { light: "github-light", dark: "github-dark" },
      defaultColor: false,
    });
  } catch {
    return null;
  }
}

export function rehypePost() {
  return (tree: HRoot, file: VFile) => {
    const ctx = file.data.ctx;
    if (ctx === undefined) return;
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
        parent !== undefined &&
        index !== undefined
      ) {
        const code = node.children.find(
          (c): c is Element => c.type === "element" && c.tagName === "code",
        );
        if (code === undefined) return undefined;
        const rawCls = code.properties.className;
        const cls = Array.isArray(rawCls) ? rawCls.map(String) : [];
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
          return undefined;
        }
        const hl = highlight(text, lang);
        const inner: Element["children"] =
          hl !== null
            ? [{ type: "raw", value: hl }]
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
            ...(lang !== ""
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

function hastText(node: ElementContent): string {
  if (node.type === "text") return node.value;
  if ("children" in node) return node.children.map(hastText).join("");
  return "";
}

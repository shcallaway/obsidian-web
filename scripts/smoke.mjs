// Synthetic-vault smoke run: starts the viewer on a copy of fixtures/demo-vault, checks the
// feature list from the PRD end to end and a live edit and delete. Exits 1 on the first failure.
// The fixtures are made up; this never touches a real vault.
import { spawn } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

const tmp = mkdtempSync(join(tmpdir(), "ow-smoke-"));
const vault = join(tmp, "vault");
cpSync(new URL("../fixtures/demo-vault", import.meta.url), vault, {
  recursive: true,
});
const port = 18082;
const base = `http://127.0.0.1:${port}`;
const child = spawn(
  process.execPath,
  [
    "--experimental-strip-types",
    "--disable-warning=ExperimentalWarning",
    "app/server.ts",
  ],
  {
    cwd: new URL("..", import.meta.url).pathname,
    env: {
      ...process.env,
      VAULT_DIR: vault,
      DATA_DIR: tmp,
      STATE_DIR: join(tmp, "state"),
      APP_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "inherit"],
  },
);
let log = "";
child.stdout.on("data", (d) => {
  log += String(d);
});
/** @param {number} ms */
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
let failed = 0;
/**
 * @param {string} name
 * @param {boolean | undefined} ok
 * @param {string} [extra]
 */
const check = (name, ok, extra = "") => {
  console.log(
    `${ok === true ? "ok  " : "FAIL"} ${name}${extra !== "" ? ` (${extra})` : ""}`,
  );
  if (ok !== true) failed++;
};
/**
 * @param {string} path
 * @param {RequestInit} [init]
 */
const get = (path, init) => fetch(base + path, { redirect: "manual", ...init });
/** @param {string} path */
const text = async (path) => (await get(path)).text();
/**
 * @template T
 * @param {string} path
 * @param {z.ZodType<T>} schema
 * @returns {Promise<T>}
 */
const getJson = async (path, schema) =>
  schema.parse(await (await get(path)).json());

try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await get("/health")).status === 200) break;
    } catch {
      // not up yet
    }
    await sleep(250);
  }
  check("health is up", (await get("/health")).status === 200);
  const st = await getJson(
    "/status.json",
    z.object({ state: z.string(), build: z.object({ notes: z.number() }) }),
  );
  check(
    "status reports serving or setup state",
    typeof st.state === "string" && st.build.notes === 13,
    `${st.build.notes} notes`,
  );

  const plan = "/projects/home-lab/home-lab-backup-plan";
  const html = await text(plan);
  check("note page renders", html.includes("Home lab backup plan"));
  check(
    "page title is not repeated by the body",
    (html.match(/<h1/g) ?? []).length === 1,
  );
  check(
    "wikilink with alias resolves",
    html.includes('href="/projects/home-lab/nas-setup"'),
  );
  check(
    "heading link and note+heading link",
    html.includes('href="#restore-drill"') &&
      html.includes("restore-drill-checklist#steps"),
  );
  check("highlight", html.includes("<mark>"));
  check(
    "callouts by type",
    ["note", "warning", "tip", "question"].every((t) =>
      html.includes(`data-callout="${t}"`),
    ),
  );
  check("comment hidden", !html.includes("hidden comment"));
  check("code highlighted", html.includes("shiki"));
  check("mermaid block", html.includes('class="mermaid"'));
  check("task list", html.includes("contains-task-list"));
  check(
    "note, heading, block and image embeds",
    html.includes("Choose a dataset") &&
      html.includes("99.9% uptime") &&
      html.includes("/attachments/diagram.png"),
  );
  check("embed loop guarded", !html.includes("Maximum call stack"));
  check("unresolved link shown as text", html.includes('class="unresolved"'));
  check("code span link stays code", html.includes("[[Not a link]]"));
  check("tags link to tag pages", html.includes('href="/tags/homelab"'));
  check(
    "backlinks present",
    (await text("/projects/home-lab/nas-setup")).includes("Linked from"),
  );
  const net = await text("/projects/home-lab/network-map");
  check(
    "raw html sanitised",
    !net.includes("onclick") &&
      !net.includes("alert(2)") &&
      !net.includes("javascript:"),
  );
  check(
    "same-named notes do not collide",
    (await get("/projects/garden/network-map")).status === 200,
  );
  check(
    "alias redirects to the note",
    (await get("/areas/kyoto")).status === 302 &&
      (await get("/areas/japan-trip")).status === 302,
  );
  check(
    "alias redirects at the site root too (old Quartz URLs)",
    (await get("/japan-trip")).status === 302 &&
      (await get("/Kyoto")).status === 302,
  );
  check(
    "folder note serves at folder url",
    (await text("/projects/garden/")).includes("A folder note"),
  );
  check("folder listing", (await text("/projects/")).includes("Home lab"));
  check(
    "tag page and nested tag",
    (await text("/tags/homelab")).includes("NAS setup") &&
      (await get("/tags/homelab/retention")).status === 200,
  );
  check(
    "tag inside square brackets is a tag",
    (await get("/tags/bracketed-tag")).status === 200,
  );
  check(
    "accented url",
    (await get("/reference/caf%C3%A9-notes/cr%C3%A8me-br%C3%BBl%C3%A9e"))
      .status === 200,
  );
  check(
    "asset served with type",
    (await get("/attachments/diagram.png")).headers.get("content-type") ===
      "image/png",
  );
  check(
    "no folder is hidden",
    (await get("/about-me/private")).status === 200 &&
      (await get("/scratch/draft")).status === 200,
  );
  const miss = await get("/projects/home-lab/nas-setupp");
  const missText = await miss.text();
  check(
    "missing page is a 404 that offers the nearest note",
    miss.status === 404 && missText.includes("NAS setup"),
  );
  check(
    "titles index",
    (await getJson("/_/titles.json", z.object({ items: z.array(z.unknown()) })))
      .items.length === 13,
  );
  const SearchOut = z.object({
    results: z.array(
      z.object({ title: z.string(), path: z.string(), snippet: z.string() }),
    ),
  });
  /**
   * @param {string} q
   * @param {string} [extra]
   */
  const find = (q, extra = "") =>
    getJson(`/_/search?q=${encodeURIComponent(q)}${extra}`, SearchOut);
  // The built-in index fills in right after the vault is read.
  let hit = await find("snapshots");
  for (let i = 0; i < 40 && hit.results.length === 0; i++) {
    await sleep(250);
    hit = await find("snapshots");
  }
  check(
    "built-in search finds text inside a note, with a snippet",
    hit.results.some(
      (r) =>
        r.path.endsWith("Home lab backup plan.md") &&
        r.snippet.toLowerCase().includes("snapshots"),
    ),
  );
  check(
    "search tolerates a typo",
    (await find("snapshotz")).results.some((r) =>
      r.path.endsWith("Home lab backup plan.md"),
    ),
  );
  check(
    "search filters by folder and by tag",
    (await find("snapshots", "&folder=Reference")).results.length === 0 &&
      (await find("snapshots", "&folder=Projects")).results.length > 0 &&
      (await find("snapshots", "&tag=homelab")).results.length > 0 &&
      (await find("snapshots", "&tag=nonexistent")).results.length === 0,
  );
  check(
    "status reports the built-in engine",
    (await text("/status.json")).includes('"engine":"builtin"'),
  );
  const sec = (await get(plan)).headers;
  check(
    "security headers",
    sec.get("x-robots-tag")?.includes("noindex") === true &&
      sec.get("referrer-policy") === "no-referrer" &&
      sec.get("content-security-policy")?.includes("script-src 'self'") ===
        true,
  );
  check(
    "broken links report",
    (
      await getJson(
        "/broken-links.json",
        z.object({ summary: z.object({ broken: z.number() }) }),
      )
    ).summary.broken === 3,
  );

  // Live: a new note appears, an edit shows, a delete goes, all within a couple of seconds.
  const sse = await get("/_/events");
  if (sse.body === null) throw new Error("no event stream body");
  const reader = sse.body.pipeThrough(new TextDecoderStream()).getReader();
  let events = "";
  const pump = async () => {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      events += value;
    }
  };
  pump().catch(() => undefined);
  mkdirSync(join(vault, "Hermes"), { recursive: true });
  const t0 = Date.now();
  writeFileSync(
    join(vault, "Hermes", "Smoke note.md"),
    "# Smoke note\n\nlinks to [[NAS setup]] first version\n",
  );
  /** @type {number | null} */
  let seen = null;
  while (Date.now() - t0 < 5000) {
    if ((await get("/hermes/smoke-note")).status === 200) {
      seen = Date.now() - t0;
      break;
    }
    await sleep(100);
  }
  check(
    "new note visible within 3s",
    seen !== null && seen < 3000,
    `${seen} ms`,
  );
  check("change event pushed to the page", events.includes("event: change"));
  check(
    "new note is searchable within 3s",
    await (async () => {
      const ts = Date.now();
      while (Date.now() - ts < 3000) {
        if (
          (await find("links to first version")).results.some(
            (r) => r.path === "Hermes/Smoke note.md",
          )
        )
          return true;
        await sleep(100);
      }
      return false;
    })(),
  );
  check(
    "new note adds a backlink",
    (await text("/projects/home-lab/nas-setup")).includes("Smoke note"),
  );
  const t1 = Date.now();
  writeFileSync(
    join(vault, "Hermes", "Smoke note.md"),
    "# Smoke note\n\nsecond version\n",
  );
  let edited = null;
  while (Date.now() - t1 < 5000) {
    if ((await text("/hermes/smoke-note")).includes("second version")) {
      edited = Date.now() - t1;
      break;
    }
    await sleep(100);
  }
  check(
    "edit visible within 3s",
    edited !== null && edited < 3000,
    `${edited} ms`,
  );
  rmSync(join(vault, "Hermes", "Smoke note.md"));
  const t2 = Date.now();
  /** @type {number | null} */
  let gone = null;
  while (Date.now() - t2 < 5000) {
    if ((await get("/hermes/smoke-note")).status === 404) {
      gone = Date.now() - t2;
      break;
    }
    await sleep(100);
  }
  check("delete visible within 3s", gone !== null && gone < 3000, `${gone} ms`);
  check(
    "deleted note leaves the search index",
    (await find("second version")).results.length === 0,
  );
  reader.cancel().catch(() => undefined);
  check(
    "logs hold no note titles",
    !log.includes("Smoke note") && !log.includes("Home lab"),
  );
} finally {
  child.kill();
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("smoke passed");

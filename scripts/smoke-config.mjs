// Config smoke run: starts the viewer on a copy of fixtures/demo-vault with HIDDEN_FOLDERS, SITE_TITLE
// and VAULT_SOURCE=folder set, and checks that hidden folders are gone everywhere and the title applies.
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "ow-config-"));
const vault = join(tmp, "vault");
cpSync(new URL("../fixtures/demo-vault", import.meta.url), vault, {
  recursive: true,
});
const port = 18083;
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
      VAULT_SOURCE: "folder",
      HIDDEN_FOLDERS: "personal, Drafts/",
      SITE_TITLE: "Demo Notes",
      TZ: "UTC",
    },
    stdio: ["ignore", "ignore", "inherit"],
  },
);
let failed = 0;
/**
 * @param {string} name
 * @param {boolean} ok
 */
const check = (name, ok) => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}`);
  if (!ok) failed++;
};
/** @param {string} path */
const get = (path) => fetch(`${base}${path}`, { redirect: "manual" });
/** @param {number} ms */
const sleep = (ms) =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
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
  check(
    "hidden folders are not served",
    (await get("/personal/private")).status === 404 &&
      (await get("/drafts/draft")).status === 404,
  );
  check(
    "hidden notes are not in the title index",
    !(await (await get("/_/titles.json")).text()).includes("Draft"),
  );
  await sleep(1500);
  const found = await (await get("/_/search?q=HIDDEN_FOLDERS")).text();
  check("hidden notes are not searchable", !found.includes("Draft.md"));
  check(
    "other folders still served",
    (await get("/projects/home-lab/nas-setup")).status === 200,
  );
  const home = await (await get("/")).text();
  check("SITE_TITLE names the site", home.includes("Demo Notes"));
  const status = await (await get("/status.json")).text();
  check("folder source reports serving", status.includes('"state":"serving"'));
  check(
    "setup page is off in folder mode",
    (await get("/setup")).status === 404,
  );
} finally {
  child.kill();
  rmSync(tmp, { recursive: true, force: true });
}
if (failed > 0) {
  console.error(`${failed} check(s) failed`);
  process.exit(1);
}
console.log("config smoke passed");

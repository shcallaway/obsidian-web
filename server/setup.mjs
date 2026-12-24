// One-time Obsidian sign-in for the viewer's sync mode (VAULT_SOURCE=sync), reached through the viewer
// at /setup. `ob login` takes no token from the environment on first use, so either you sign in here once,
// or you set OBSIDIAN_EMAIL and OBSIDIAN_PASSWORD (accounts without 2FA) and this process signs in at start.
// Either way it runs `ob login`, `ob sync-setup` (the end-to-end encryption password comes from
// VAULT_PASSWORD) and `ob sync-config --mode mirror-remote`, then writes /data/state/configured and answers
// 404 from then on. Passwords are passed to `ob` and never stored or logged; only the sign-in token `ob`
// writes to /data/config is kept.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";

import { z } from "zod";

const DATA = process.env.DATA_DIR ?? "/data";
const VAULT_DIR = process.env.VAULT_DIR ?? `${DATA}/vault`;
const STATE = `${DATA}/state`;
const require = createRequire(import.meta.url);
const OB = process.env.OB_BIN ?? require.resolve("obsidian-headless");
const VAULT_NAME = process.env.VAULT_NAME ?? "";
const VAULT_PASSWORD = process.env.VAULT_PASSWORD ?? "";
const EXCLUDED = process.env.SYNC_EXCLUDED_FOLDERS ?? "";
const FILE_TYPES =
  process.env.SYNC_FILE_TYPES ?? "image,audio,video,pdf,unsupported";
const PORT = Number(process.env.SETUP_PORT ?? "8081");
const env = {
  ...process.env,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME ?? `${DATA}/config`,
};

const configured = () => existsSync(`${STATE}/configured`);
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

const css = `
:root{color-scheme:light dark;--background:#f7f8f8;--foreground:#0f1011;--card:#fff;--muted:#5f636b;--primary:#5e6ad2;--on-primary:#fff;--input:#d3d5d9;--danger:#cc3535;--ring:#5e6ad2;font-family:"Inter Variable",Inter,ui-sans-serif,system-ui,sans-serif}
@media(prefers-color-scheme:dark){:root{--background:#08090a;--foreground:#f7f8f8;--card:#0f1011;--muted:#8a8f98;--input:#303236;--danger:#eb5757;--ring:#7170ff}}
*{box-sizing:border-box}body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--background);color:var(--foreground);font-size:.9375rem;line-height:1.6}
main{width:min(26rem,calc(100vw - 2rem));background:var(--card);border-radius:.75rem;padding:2rem;box-shadow:0 1px 0 rgb(0 0 0/.03),0 0 0 .5px rgb(0 0 0/.06)}
h1{margin:0 0 .5rem;font-size:1.25rem;line-height:1.75rem;letter-spacing:-.014em;font-weight:600}
p{margin:0 0 1.25rem;color:var(--muted)}label{display:block;margin:0 0 1rem;font-size:.8125rem;font-weight:500}
input{display:block;width:100%;margin-top:.375rem;height:2.5rem;padding:0 .75rem;border:1px solid var(--input);border-radius:.5rem;background:transparent;color:inherit;font:inherit;font-size:1rem}
input:focus-visible{outline:2px solid var(--ring);outline-offset:1px}
button{width:100%;height:2.5rem;border:0;border-radius:.5rem;background:var(--primary);color:var(--on-primary);font:inherit;font-weight:500;cursor:pointer}
button:disabled{opacity:.6;cursor:progress}.error{color:var(--danger);font-weight:500}code{font-family:"JetBrains Mono",ui-monospace,monospace;font-size:.8125rem}a{color:inherit}`;

/**
 * @param {string} body
 * @param {number} [status]
 */
function page(body, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer"><title>Sign in to Obsidian</title><style>${css}</style></head><body><main>${body}</main></body></html>`;
  return { status, html };
}

/**
 * @param {string} [error]
 * @param {string} [email]
 */
const form = (error = "", email = "") =>
  page(`<h1>Link this viewer to Obsidian</h1>
<p>Sign in once with the Obsidian account that owns the vault <code>${esc(VAULT_NAME === "" ? "?" : VAULT_NAME)}</code>. Only the sign-in token is kept.</p>
${error !== "" ? `<p class="error" role="alert">${esc(error)}</p>` : ""}
<form method="post" action="/setup/login" onsubmit="this.querySelector('button').disabled=true">
<label>Email<input name="email" type="email" autocomplete="username" required value="${esc(email)}"></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required></label>
<label>2FA code<input name="mfa" inputmode="numeric" autocomplete="one-time-code" placeholder="Leave empty if you have none"></label>
<button type="submit">Link vault</button></form>`);

const done = () =>
  page(
    `<h1>Linked</h1><p>The first sync is running. The site appears at <a href="/">the home page</a> in a few minutes, and this page is gone.</p>`,
  );

/**
 * @param {string[]} args
 * @param {string[]} secrets
 * @returns {Promise<{ code: number; out: string }>}
 */
function ob(args, secrets) {
  return new Promise((resolve) => {
    execFile(
      OB,
      args,
      { env, timeout: 120_000, maxBuffer: 4_000_000 },
      (err, stdout, stderr) => {
        let out = `${stdout}\n${stderr}`;
        for (const s of secrets) if (s !== "") out = out.split(s).join("***");
        let code = 0;
        if (err !== null) code = typeof err.code === "number" ? err.code : 1;
        resolve({ code, out: out.trim() });
      },
    );
  });
}

const RemoteVaults = z.object({
  vaults: z
    .array(z.object({ name: z.string().optional(), id: z.string().optional() }))
    .optional(),
  shared: z
    .array(z.object({ name: z.string().optional(), id: z.string().optional() }))
    .optional(),
});

/** The last `n` characters of a command's output, or a fallback when it printed nothing. */
const tail = (/** @type {string} */ out, /** @type {number} */ n) => {
  const t = out.slice(-n);
  return t === "" ? "unknown error" : t;
};

let busy = false;
/**
 * @param {{ email: string; password: string; mfa: string }} creds
 * @returns {Promise<{ error?: string }>}
 */
async function link({ email, password, mfa }) {
  const secrets = [password, VAULT_PASSWORD];
  const login = await ob(
    [
      "login",
      "--email",
      email,
      "--password",
      password,
      ...(mfa !== "" ? ["--mfa", mfa] : []),
    ],
    secrets,
  );
  if (login.code !== 0 || !/Logged in/i.test(login.out)) {
    if (/2FA/i.test(login.out) && mfa === "")
      return {
        error: "This account has 2FA on. Enter the current code and try again.",
      };
    if (/2FA code is incorrect/i.test(login.out))
      return { error: "The 2FA code was not accepted. Enter a fresh code." };
    console.error("login failed:", login.out.slice(-300));
    return { error: "Obsidian did not accept that email, password or code." };
  }
  const list = await ob(["sync-list-remote", "--json"], secrets);
  /** @type {Array<{ name?: string | undefined; id?: string | undefined }>} */
  let vaults = [];
  try {
    const j = RemoteVaults.parse(
      JSON.parse(list.out.slice(list.out.indexOf("{"))),
    );
    vaults = [...(j.vaults ?? []), ...(j.shared ?? [])];
  } catch {
    // catch-default: an unparsable list is reported below as "vault not found".
  }
  if (!vaults.some((v) => v.name === VAULT_NAME || v.id === VAULT_NAME)) {
    const names = vaults.map((v) => v.name ?? "").join(", ");
    return {
      error: `Signed in, but no vault named ${VAULT_NAME} on this account (found: ${names === "" ? "none" : names}).`,
    };
  }
  mkdirSync(VAULT_DIR, { recursive: true });
  const setup = await ob(
    [
      "sync-setup",
      "--vault",
      VAULT_NAME,
      "--path",
      VAULT_DIR,
      "--password",
      VAULT_PASSWORD,
      "--device-name",
      "obsidian-web",
      "--json",
    ],
    secrets,
  );
  if (setup.code !== 0) {
    console.error("sync-setup failed:", setup.out.slice(-400));
    return {
      error: `Vault setup failed: ${tail(setup.out, 200)}`,
    };
  }
  const cfg = await ob(
    [
      "sync-config",
      "--path",
      VAULT_DIR,
      "--mode",
      "mirror-remote",
      "--excluded-folders",
      EXCLUDED,
      "--file-types",
      FILE_TYPES,
      "--json",
    ],
    secrets,
  );
  if (cfg.code !== 0) {
    console.error("sync-config failed:", cfg.out.slice(-400));
    return {
      error: `Sync configuration failed: ${tail(cfg.out, 200)}`,
    };
  }
  mkdirSync(STATE, { recursive: true });
  writeFileSync(
    `${STATE}/configured`,
    JSON.stringify({ at: new Date().toISOString(), vault: VAULT_NAME }) + "\n",
  );
  return {};
}

/** @param {import("node:http").IncomingMessage} req */
const readBody = (req) =>
  new Promise((resolve, reject) => {
    let b = "";
    req.setEncoding("utf8");
    req.on("data", (/** @type {string} */ c) => {
      b += c;
      if (b.length > 20_000) reject(new Error("body too large"));
    });
    req.on("end", () => {
      resolve(b);
    });
    req.on("error", reject);
  });

/**
 * @param {import("node:http").ServerResponse} res
 * @param {{ status: number; html: string }} reply
 */
const send = (res, { status, html }) => {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(html);
};
/** @param {import("node:http").ServerResponse} res */
const notFound = (res) => {
  send(res, page("<h1>Not found</h1>", 404));
};

/** True when the request did not come from this host's own form. */
function isCrossOrigin(/** @type {import("node:http").IncomingMessage} */ req) {
  // Same-origin only: the form posts from this host.
  // Browsers send `Origin: null` under the no-referrer policy, so trust Sec-Fetch-Site first
  // and only parse a real origin (new URL("null") throws "Invalid URL").
  const site = req.headers["sec-fetch-site"];
  const origin = req.headers.origin;
  if (site !== undefined && site !== "")
    return site !== "same-origin" && site !== "none";
  if (origin !== undefined && origin !== "" && origin !== "null") {
    try {
      return new URL(origin).host !== req.headers.host;
    } catch {
      return true;
    }
  }
  return false;
}

/** @param {string} email @param {string} password @param {string} mfa */
async function runLink(email, password, mfa) {
  busy = true;
  try {
    return await link({ email, password, mfa });
  } finally {
    busy = false;
  }
}

/**
 * @param {import("node:http").IncomingMessage} req
 * @param {import("node:http").ServerResponse} res
 */
async function handle(req, res) {
  try {
    const url = new URL(req.url ?? "/", "http://x");
    if (configured()) {
      notFound(res);
      return;
    }
    if (
      req.method === "GET" &&
      (url.pathname === "/setup" || url.pathname === "/setup/")
    ) {
      send(res, form());
      return;
    }
    if (req.method === "POST" && url.pathname === "/setup/login") {
      if (isCrossOrigin(req)) {
        send(res, page("<h1>Forbidden</h1>", 403));
        return;
      }
      if (busy) {
        send(res, form("A sign-in is already running. Wait a moment."));
        return;
      }
      const p = new URLSearchParams(String(await readBody(req)));
      const email = (p.get("email") ?? "").trim();
      const password = p.get("password") ?? "";
      const mfa = (p.get("mfa") ?? "").replace(/\s+/g, "");
      if (email === "" || password === "") {
        send(res, form("Enter your email and password.", email));
        return;
      }
      if (VAULT_NAME === "" || VAULT_PASSWORD === "") {
        send(
          res,
          form(
            "VAULT_NAME or VAULT_PASSWORD is not set on this service.",
            email,
          ),
        );
        return;
      }
      const r = await runLink(email, password, mfa);
      send(res, r.error !== undefined ? form(r.error, email) : done());
      return;
    }
    notFound(res);
  } catch (e) {
    console.error("setup error:", e instanceof Error ? e.message : String(e));
    send(
      res,
      page("<h1>Something went wrong</h1><p>Check the service logs.</p>", 500),
    );
  }
}

createServer((req, res) => {
  handle(req, res).catch((/** @type {unknown} */ e) => {
    console.error("setup error:", e instanceof Error ? e.message : String(e));
  });
}).listen(PORT, "127.0.0.1", () => {
  console.log(
    JSON.stringify({
      event: "setup_listening",
      port: PORT,
      configured: configured(),
    }),
  );
});

// Unattended sign-in from the environment (no 2FA accounts only: a 2FA code cannot be preset).
const AUTO_EMAIL = (process.env.OBSIDIAN_EMAIL ?? "").trim();
const AUTO_PASSWORD = process.env.OBSIDIAN_PASSWORD ?? "";
if (
  !configured() &&
  AUTO_EMAIL !== "" &&
  AUTO_PASSWORD !== "" &&
  VAULT_NAME !== "" &&
  VAULT_PASSWORD !== ""
) {
  runLink(AUTO_EMAIL, AUTO_PASSWORD, "")
    .then((r) => {
      console.log(
        JSON.stringify({
          level: r.error === undefined ? "info" : "error",
          event: r.error === undefined ? "auto_link_done" : "auto_link_failed",
          ...(r.error === undefined ? {} : { message: r.error }),
        }),
      );
    })
    .catch((/** @type {unknown} */ e) => {
      console.error(
        "auto link error:",
        e instanceof Error ? e.message : String(e),
      );
    });
}

#!/usr/bin/env python3
"""Builds the open-source tree from this repository's HEAD into OUTDIR (no git history).

Usage: python3 scripts/export-oss.py OUTDIR

Keeps everything generic and drops what only the private deployment needs: the Railway files, the
tailnet sidecar (re-added as a placeholder example under deploy/), the design-system sync script and
the shared lint package (replaced by the same tools called directly, with their config inlined).
Fails when the scrub grep finds a private term in the result.
"""

import json
import re
import shutil
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
LINT_PKG = REPO / "node_modules/@shcallaway/lint"

# Terms that must not appear anywhere in the exported tree (case-insensitive).
SCRUB = [
    "siamese",
    "shcallaway.link",
    "sherwoodcallaway",
    "sazabi",
    "e6df561a",
    "about me",
    "scratch",
    "vault-cortex.railway",
    "obsidian-web",
    "mcp-kit",
    "tag:mcp-server",
]
# Allowed hits: the license holder's name, nothing else.
ALLOW_LINE = re.compile(r"^Copyright \(c\) 2026 Sherwood Callaway$")
SCRUB_PERSON = ["sherwood", "callaway", "shcallaway"]


def sh(*args, cwd=None):
    return subprocess.run(args, cwd=cwd, check=True, capture_output=True, text=True).stdout


def jsonc(text: str):
    return json.loads("\n".join(l for l in text.splitlines() if not l.strip().startswith("//")))


def main(out: Path):
    if out.exists():
        shutil.rmtree(out)
    out.mkdir(parents=True)
    tar = subprocess.run(["git", "archive", "HEAD"], cwd=REPO, check=True, capture_output=True).stdout
    subprocess.run(["tar", "-x", "-C", str(out)], input=tar, check=True)

    # ---- the project's old private name becomes its public one in every text file
    for f in out.rglob("*"):
        if f.is_file() and f.suffix in {".ts", ".mjs", ".js", ".sh", ".md", ".json", ".yml", ".toml"}:
            if f.name == "package-lock.json":
                continue
            t = f.read_text()
            if "obsidian-web" in t:
                f.write_text(t.replace("obsidian-web", "vault-viewer"))

    # ---- drop private-deployment files
    for rel in [
        "railway-standard.json",
        "lint-budget.json",
        ".oxlintrc.json",
        "scripts/sync-gui.mjs",
        "scripts/export-oss.py",
        ".github/workflows/railway.yml",
        ".github/workflows/checks.yml",
        ".github/workflows/web-build.yml",
        "package-lock.json",
    ]:
        (out / rel).unlink()

    # ---- deploy/ examples (placeholders only)
    tail = out / "tailnet"
    dst = out / "deploy/tailscale"
    dst.mkdir(parents=True)
    shutil.copy(tail / "Dockerfile", dst / "Dockerfile")
    ep = (tail / "entrypoint.sh").read_text()
    body = ep[ep.index("# Env:") :]
    header = """#!/bin/sh
# Tailscale sidecar for the vault viewer: joins one tailnet as a tagged node and serves
# https://<hostname>.<tailnet>.ts.net/ by proxying to UPSTREAM (the viewer, port 8080). It supervises
# itself: any unrecoverable state exits non-zero so the platform's restart policy restarts the container.
#
# Never re-register under a new name: a restart reads the saved node from the state volume and must not
# log in again, because a fresh login with the auth key creates a new machine, and while the old one still
# exists the control plane names it <hostname>-1. So:
#   - `tailscaled` answers with NoState for a moment while it loads its state; that is "not loaded
#     yet", never "needs login". We wait for a settled state before deciding anything.
#   - A failed `tailscale up` is retried in this process (tailscaled keeps running, same state dir);
#     it never exits and restarts the container on one failed attempt. A fatal exit stops tailscaled
#     cleanly first so the state file is not cut off mid-write.
#   - The auth key is used only when the settled state is NeedsLogin.
#   - The node's own name is checked against TS_HOSTNAME after login and on every poll. A different
#     name is logged as an ERROR; if it lasts TS_NAME_GRACE_SECONDS the container exits non-zero.
#     Fix: delete the stale machine in the Tailscale admin console and rename the new one.
#
"""
    body = body.replace("tag:mcp-server", "tag:vault-viewer")
    body = body.replace("e.g. bing-webmaster", "e.g. vault")
    body = body.replace("api.railway.internal:8080", "viewer:8080")
    body = body.replace("(e.g. obsidian-1)", "(e.g. vault-1)")
    body = body.replace("(the alerts gate reads it through Railway logs)", "(for log-based alerts)")
    body = re.sub(r"\(the host cannot reach a [^)]*\)", "(for log-based alerts)", body)
    body = body.replace("Heartbeat the monitor reads through Railway logs", "Heartbeat for log-based alerts")
    body = body.replace("obsidian.siamese-chromatic.ts.net", "vault.example-tailnet.ts.net")
    (dst / "entrypoint.sh").write_text(header + body)
    (dst / "entrypoint.sh").chmod(0o755)
    df = (dst / "Dockerfile").read_text()
    df = re.sub(r"^#.*\n", "", df, flags=re.M)
    df = (
        "# Tailscale sidecar for the vault viewer (userspace networking, tagged node on a state volume).\n"
        "# Mount a volume at /var/lib/tailscale so the node survives restarts.\n" + df
    )
    (dst / "Dockerfile").write_text(df)
    (dst / "README.md").write_text(
        """# Tailscale sidecar (optional example)

Puts the viewer on a private [Tailscale](https://tailscale.com) network so only your devices can reach it,
with an HTTPS certificate for `https://<TS_HOSTNAME>.<your-tailnet>.ts.net`.

1. Enable HTTPS in your tailnet's DNS settings, and create a tag (for example `tag:vault-viewer`) with
   an owner in your ACL policy.
2. Create an auth key or OAuth client allowed to register that tag.
3. Run this image next to the viewer, with a volume at `/var/lib/tailscale`:

```sh
docker build -t vault-viewer-tailscale deploy/tailscale
docker run -d --name vault-viewer-tailscale --restart unless-stopped \\
  --network <network of the viewer> -v vault-viewer-ts:/var/lib/tailscale \\
  -e TS_AUTHKEY=tskey-... -e TS_HOSTNAME=vault -e UPSTREAM=viewer:8080 \\
  vault-viewer-tailscale
```

Do not publish the viewer's own port when you use this: the sidecar reaches it over the Docker network.
The variables the script reads are documented at the top of `entrypoint.sh`.
"""
    )
    rw = out / "deploy/railway"
    rw.mkdir(parents=True)
    (rw / "railway.toml").write_text(
        """# Example Railway config for the viewer service. In the service settings, set the config file path to
# /deploy/railway/railway.toml (or copy these values into the dashboard).
[build]
builder = "DOCKERFILE"
dockerfilePath = "Dockerfile"

[deploy]
healthcheckPath = "/livez"
healthcheckTimeout = 120
restartPolicyType = "ALWAYS"
"""
    )
    (rw / "README.md").write_text(
        """# Railway (optional example)

The image runs on any container host; this is how to run it on [Railway](https://railway.com).

1. Create a service from this repository. Railway builds the root `Dockerfile`. Point the service's config
   file at `/deploy/railway/railway.toml` (health check on `/livez`).
2. Add a volume mounted at `/data`.
3. Set variables (see `.env.example`): `VAULT_SOURCE=sync`, `VAULT_NAME`, `VAULT_PASSWORD`, and
   `OBSIDIAN_EMAIL` / `OBSIDIAN_PASSWORD` for an account without 2FA, or open `/setup` once to sign in.
   Optionally `SITE_TITLE`, `TZ`, `HIDDEN_FOLDERS`.
4. Do not give the service a public domain unless something in front of it authenticates (see
   `SECURITY.md`). To keep it private, run the Tailscale sidecar from `deploy/tailscale/` as a second
   service with `UPSTREAM=<service>.railway.internal:8080`; the sidecar service sets its root directory to
   `/deploy/tailscale` and mounts its own volume at `/var/lib/tailscale`.
"""
    )
    shutil.rmtree(tail)

    # ---- design system: the stylesheet is vendored; keep it as a plain source file
    gui = out / "app/styles/gui.css"
    css = gui.read_text()
    css = re.sub(r"^/\* GENERATED.*?\*/\n", "", css, count=1, flags=re.S)
    gui.write_text(
        "/* Design tokens: colour ladders (light and dark), type and radius roles, prose and reading styles.\n"
        "   Vendored as plain CSS; edit freely. */\n" + css
    )
    app_css = out / "app/styles/app.css"
    t = app_css.read_text()
    t = re.sub(
        r"/\* Vault viewer:.*?\*/",
        "/* Vault viewer: layout and Obsidian blocks on top of the design tokens in gui.css. Colour, type, radius\n"
        "   and the reading prose scale come from the tokens; only layout and the few note-specific blocks\n"
        "   (callouts by type, embeds, code label, palette) live here. */",
        t,
        count=1,
        flags=re.S,
    )
    app_css.write_text(t)

    # ---- tooling: the same tools, called directly, config inlined
    pkg = json.loads((out / "package.json").read_text())
    del pkg["devDependencies"]["@shcallaway/lint"]
    lint_pkg = json.loads((LINT_PKG / "package.json").read_text())
    for tool in ("knip", "oxfmt", "oxlint"):
        pkg["devDependencies"][tool] = lint_pkg["dependencies"][tool]
    pkg["devDependencies"] = dict(sorted(pkg["devDependencies"].items()))
    pkg["scripts"] = {
        "typecheck": "tsc --noEmit -p tsconfig.json && tsc --noEmit -p tsconfig.web.json",
        "lint": "oxfmt --check app scripts server && oxlint --deny-warnings app scripts server && npm run typecheck && knip",
        "format": "oxfmt --write app scripts server && oxlint --fix app scripts server",
        "build": "npm run lint && node scripts/check-build.mjs",
        "dev": pkg["scripts"]["dev"],
        "check": "npm run lint",
    }
    (out / "package.json").write_text(json.dumps(pkg, indent=2) + "\n")

    base = json.loads((LINT_PKG / "tsconfig/base.json").read_text())["compilerOptions"]
    for name, extra in (("tsconfig.json", None), ("tsconfig.web.json", None)):
        cfg = json.loads((out / name).read_text())
        cfg.pop("extends")
        opts = dict(base)
        if name == "tsconfig.json":
            opts["types"] = ["node"]
        else:
            opts["lib"] = ["ES2023", "DOM", "DOM.Iterable"]
        opts.update(cfg["compilerOptions"])
        cfg["compilerOptions"] = opts
        (out / name).write_text(json.dumps(cfg, indent=2) + "\n")

    ox = jsonc((LINT_PKG / "oxlint.json").read_text())
    ox.pop("$schema", None)
    ox["plugins"] = ["eslint", "typescript", "unicorn", "import", "oxc", "promise", "node"]
    ox["rules"] = {
        k: v for k, v in ox["rules"].items() if not k.startswith(("react/", "jsx-a11y/"))
    }
    ox["rules"]["import/no-unassigned-import"] = ["error", {"allow": ["**/*.css"]}]
    ox["ignorePatterns"] = [p for p in ox["ignorePatterns"] if "railway" not in p and "sst" not in p]
    (out / ".oxlintrc.json").write_text(json.dumps(ox, indent=2) + "\n")
    fmt = json.loads((LINT_PKG / "oxfmt.json").read_text())
    fmt.pop("$schema", None)
    fmt["ignorePatterns"] = [p for p in fmt["ignorePatterns"] if "railway" not in p]
    fmt["ignorePatterns"] += ["package-lock.json", "docs/**", "deploy/**"]
    (out / ".oxfmtrc.json").write_text(json.dumps(fmt, indent=2) + "\n")

    # ---- CI
    ci_head = """name: CI
on:
  pull_request:
  push:
    branches: [main]
permissions:
  contents: read
jobs:
  checks:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
      - uses: actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020 # v4.4.0
        with:
          node-version: 22
          cache: npm
      - run: npm ci --no-audit --no-fund
      - run: npm run typecheck
      - run: npm run lint
      # Syntax-checks the scripts and runs the demo-vault smoke runs (no unit tests in this project).
      - run: node scripts/check-build.mjs
"""
    web = (REPO / ".github/workflows/web-build.yml").read_text()
    docker_jobs = web[web.index("  build:") :].replace("  build:", "  image:", 1)
    (out / ".github/workflows/ci.yml").write_text(ci_head + docker_jobs)

    # ---- the package lock is regenerated against the new package.json
    sh("npm", "install", "--package-lock-only", "--no-audit", "--no-fund", cwd=out)

    # ---- scrub check
    hits = []
    for f in sorted(out.rglob("*")):
        if not f.is_file() or f.suffix in {".png", ".pdf", ".woff2"} or "node_modules" in f.parts:
            continue
        if f.name == "package-lock.json":
            continue
        try:
            text = f.read_text()
        except UnicodeDecodeError:
            continue
        for n, line in enumerate(text.splitlines(), 1):
            low = line.lower()
            for term in SCRUB:
                if term in low:
                    hits.append((f.relative_to(out), n, term))
            if any(p in low for p in SCRUB_PERSON) and not ALLOW_LINE.match(line.strip()):
                hits.append((f.relative_to(out), n, "person"))
    for h in hits:
        print("SCRUB HIT", *h)
    if hits:
        sys.exit(1)
    print("exported", out)


if __name__ == "__main__":
    if len(sys.argv) != 2:
        sys.exit(__doc__)
    main(Path(sys.argv[1]))

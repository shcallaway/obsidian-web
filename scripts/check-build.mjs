// "Build" for an app with no build step: syntax-check every script and run the synthetic smoke test.
import { execFileSync } from "node:child_process";
import { readdirSync } from "node:fs";

for (const f of readdirSync(new URL(".", import.meta.url))) {
  if (f.endsWith(".mjs"))
    execFileSync(
      process.execPath,
      ["--check", new URL(f, import.meta.url).pathname],
      { stdio: "inherit" },
    );
}
for (const f of readdirSync(new URL("../app/static", import.meta.url))) {
  if (f.endsWith(".js"))
    execFileSync(
      process.execPath,
      ["--check", new URL(`../app/static/${f}`, import.meta.url).pathname],
      { stdio: "inherit" },
    );
}
execFileSync(
  process.execPath,
  [new URL("smoke.mjs", import.meta.url).pathname],
  { stdio: "inherit" },
);
execFileSync(
  process.execPath,
  [new URL("smoke-config.mjs", import.meta.url).pathname],
  { stdio: "inherit" },
);

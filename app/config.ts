// Runtime configuration, read from the environment. Every variable is documented in .env.example.

const list = (v: string | undefined): string[] =>
  (v ?? "")
    .split(",")
    .map((s) => s.trim().replace(/^\/+|\/+$/g, ""))
    .filter((s) => s !== "");

const nonEmpty = (v: string | undefined): string | undefined =>
  v !== undefined && v.trim() !== "" ? v.trim() : undefined;

/** Name shown in the sidebar, page titles and the browser tab: SITE_TITLE, else VAULT_NAME, else "Vault". */
export const siteTitle = (): string =>
  nonEmpty(process.env.SITE_TITLE) ??
  nonEmpty(process.env.VAULT_NAME) ??
  "Vault";

/** Vault name for obsidian:// "open in Obsidian" links: VAULT_NAME, else the site title. */
export const obsidianVaultName = (): string =>
  nonEmpty(process.env.VAULT_NAME) ?? siteTitle();

/** IANA time zone for dates on pages. TZ, else UTC. */
export const timeZone = (): string => nonEmpty(process.env.TZ) ?? "UTC";

/** "sync": Obsidian Sync mirrors the vault (needs the one-time sign-in). "folder": VAULT_DIR is served as it is. */
export const vaultSource = (): "sync" | "folder" =>
  process.env.VAULT_SOURCE === "sync" ? "sync" : "folder";

const HIDDEN = list(process.env.HIDDEN_FOLDERS).map((f) => f.toLowerCase());

/** True when a vault-relative path is inside a folder listed in HIDDEN_FOLDERS (case-insensitive). */
export const isHiddenPath = (path: string): boolean => {
  if (HIDDEN.length === 0) return false;
  const p = path.toLowerCase();
  return HIDDEN.some((h) => p === h || p.startsWith(`${h}/`));
};

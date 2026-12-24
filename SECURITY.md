# Security

**The viewer has no login. It serves your whole vault to anyone who can reach it. Do not expose it to the
public internet without something in front of it that authenticates.**

What that means in practice:

- `docker-compose.yml` publishes the port on `127.0.0.1` only. Keep it that way unless a reverse proxy,
  VPN or private network (Tailscale, WireGuard, an authenticating proxy such as oauth2-proxy or
  Cloudflare Access) controls who can connect.
- Every note and every attachment in the vault is served, except Obsidian's own `.obsidian` and `.trash`
  folders and anything listed in `HIDDEN_FOLDERS`. Put private folders in `HIDDEN_FOLDERS`, or keep them
  out of the vault you point the viewer at.
- The viewer never writes to your vault. In folder mode mount it read-only. In Obsidian Sync mode the
  sync client runs in download-only (`mirror-remote`) mode.
- Credentials (`VAULT_PASSWORD`, `OBSIDIAN_PASSWORD`, `VAULT_CORTEX_TOKEN`) are read from the environment
  at run time. Never commit a `.env` file or bake them into an image. The `/setup` page is public to
  anyone who can reach the viewer until the first sign-in completes: link the vault before exposing the
  port, or set the Obsidian credentials in the environment.
- Pages are served with `noindex`, a strict Content-Security-Policy and `Referrer-Policy: no-referrer`.
  Raw HTML in notes is sanitised. Logs carry counts and timings only, never note paths or text.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability").
Please do not open a public issue for security problems.

# Railway (optional example)

The image runs on any container host; this is how to run it on [Railway](https://railway.com).

1. Create a service from this repository. Railway builds the root `Dockerfile`. Point the service's config
   file at `/deploy/railway/railway.toml` (health check on `/livez`), or set the health check path in the dashboard.
2. Add a volume mounted at `/data`.
3. Set variables (see `.env.example`): `VAULT_SOURCE=sync`, `VAULT_NAME`, `VAULT_PASSWORD`, and
   `OBSIDIAN_EMAIL` / `OBSIDIAN_PASSWORD` for an account without 2FA, or open `/setup` once to sign in.
   Optionally `SITE_TITLE`, `TZ`, `HIDDEN_FOLDERS`.
4. Do not give the service a public domain unless something in front of it authenticates (see
   `SECURITY.md`). To keep it private, run the Tailscale sidecar from `tailnet/` as a second
   service with `UPSTREAM=<service>.railway.internal:8080`; the sidecar service sets its root directory to
   `/tailnet` and mounts its own volume at `/var/lib/tailscale`.

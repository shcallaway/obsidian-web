# obsidian-web

A small, read-only web viewer for an [Obsidian](https://obsidian.md) vault. Point it at a folder of
Markdown notes, or at an Obsidian Sync vault, and read your notes in a browser: wikilinks, backlinks,
callouts, embeds, tags, folders, live updates and fast full-text search. One Node process, no build step,
no database.

It is for reading your own vault from another device on a network you control. It has **no login**: read
[SECURITY.md](SECURITY.md) before you expose it.

| A note | Search (typo-tolerant) | Dark theme |
| --- | --- | --- |
| ![A note with callouts, a table of contents and backlinks](docs/screenshots/note.png) | ![The search palette finding a note from a misspelled word](docs/screenshots/search.png) | ![The home page in dark mode](docs/screenshots/home-dark.png) |

The screenshots show the bundled demo vault (`fixtures/demo-vault`, made-up notes).

## Quick start

**Docker, the bundled demo vault:**

```sh
docker compose up --build
# open http://127.0.0.1:8080
```

**Docker, your own folder** (mounted read-only; files must be readable by uid 1000):

```sh
VAULT_PATH=~/Notes docker compose up --build
```

**Docker, Obsidian Sync** (downloads a copy of your vault; it never writes to it):

```sh
cp .env.example .env     # set VAULT_NAME and VAULT_PASSWORD (the vault's encryption password)
docker compose -f docker-compose.yml -f docker-compose.sync.yml up --build
# open http://127.0.0.1:8080/setup once and sign in to Obsidian
# (or set OBSIDIAN_EMAIL and OBSIDIAN_PASSWORD in .env for an account without 2FA)
```

**Without Docker** (Node 22.18 or newer):

```sh
npm ci
VAULT_DIR=~/Notes DATA_DIR=/tmp/obsidian-web APP_PORT=8082 \
  node --experimental-strip-types --disable-warning=ExperimentalWarning app/server.ts
```

## Configuration

Everything is an environment variable; [`.env.example`](.env.example) documents each one. The ones you
will want:

| Variable | Default | What it does |
| --- | --- | --- |
| `VAULT_SOURCE` | `folder` | `folder` serves `VAULT_DIR` as it is; `sync` mirrors an Obsidian Sync vault into it |
| `VAULT_DIR` | `/data/vault` | The folder of notes |
| `SITE_TITLE` | `Vault` | Name in the sidebar and page titles |
| `HIDDEN_FOLDERS` | empty | Comma-separated folders to leave out completely (not served, not searchable) |
| `TZ` | `UTC` | Time zone for dates |
| `APP_PORT` | `8080` | Port to listen on |
| `VAULT_CORTEX_URL`, `VAULT_CORTEX_TOKEN` | empty | Optional: answer search with a vault-cortex MCP server instead of the built-in index |

## How it works

The server reads the vault, keeps an in-memory index (links, backlinks, tags, folders, aliases) and a
full-text index ([MiniSearch](https://github.com/lucaong/minisearch)), and re-reads a note about a second
after its file changes. Pages are rendered on request as plain HTML; open pages reload themselves when
the vault changes.

- **Search:** built in. Typo tolerance, prefix matching, snippets, and filters in the ⌘K palette:
  `#tag`, `/folder`, `type:x`, `edited:7d`. The same search is at `/search?q=`.
- **Endpoints:** `/status.json` (index and sync freshness, note counts), `/broken-links.json`, `/health`, `/livez`.
- **Logs:** one JSON line per event, with counts and timings only, never note paths or text.

## Obsidian syntax

Supported: wikilinks with headings, block ids and aliases (`[[Note#Heading|label]]`, `[[Note#^id]]`);
embeds of notes, headings, blocks, images, audio, video and PDFs (`![[...]]`, with sizes); callouts
including foldable ones; inline `#tags` and nested tags; frontmatter (`aliases`, `tags`, `type`, dates and
other properties); `==highlights==`; `%%comments%%`; footnotes; GitHub-flavoured tables and task lists;
syntax-highlighted code; Mermaid diagrams; backlinks and an outline per page. Raw HTML is sanitised.

## Limits

- Read-only, single vault, no login, no editing, no comments.
- Not supported: plugins and their syntax (Dataview, Tasks queries, Templater), Canvas and Excalidraw files,
  LaTeX math, the graph view.
- The whole vault is held in memory as an index: fine for tens of thousands of notes, not for millions.
- Obsidian Sync mode depends on Obsidian's own `obsidian-headless` client, which is Obsidian's software and
  subject to its terms (see [NOTICE](NOTICE)).

## Hosting

The image runs anywhere Docker does (amd64 and arm64). [`deploy/`](deploy/) has optional examples for
Railway and for putting the viewer on a private Tailscale network, which is the setup it was built for.

## License

[MIT](LICENSE). Third-party notices, including Quartz (MIT), are in [NOTICE](NOTICE).

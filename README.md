# ObsidianVaultMCP

An MCP server that lets Claude read and edit an Obsidian vault kept in a Cloudflare
R2 bucket, which the free [Remotely Save](https://github.com/remotely-save/remotely-save)
plugin syncs to every device. It runs as a Cloudflare Worker behind Cloudflare Access,
and follows [MCPGuideline](https://github.com/ShaneQi/MCPGuideline).

- **Read tools:** `list_notes`, `read_note`, `search_notes`, `list_note_versions`, `read_note_version`
- **Write tools** (only with `ALLOW_WRITES=true`): `write_note`, `append_note`,
  `replace_in_note`, `move_note`, `delete_note`, `restore_note_version`

## How it works

```
Obsidian (Mac, iPhone, ...) --Remotely Save (S3 mode)--> R2 bucket "obsidian-kb" <--R2 binding-- Worker /mcp <-- Claude
                                                                  |                     |
                                                     cron, hourly: changed files       | search_notes
                                                                  v                     v
                                                         D1 "obsidian-vault-index" (FTS5 trigram)
```

- The bucket holds the vault as plain files, one object per file, keyed by vault path.
  Remotely Save must run **without encryption** so the Worker can read the notes.
- The Worker talks to R2 through a binding: no keys, no outbound calls.
- **Edits reach devices** on their next sync. Remotely Save notices a change by the
  object's last-modified time and size, or by its `mtime` metadata when "Use Accurate
  MTime" is on; every write here sets `mtime` (seconds) and keeps `ctime`.
  Notes and their metadata carry no writer mark (a deliberate exception to the
  guideline's "mark what you wrote"); `.history/` records each change's reason.
- **No blind overwrites.** `write_note` and `delete_note` take the `version` (R2 etag)
  from `read_note` and refuse if the note changed since; `append_note` and
  `replace_in_note` re-read and write conditionally.
- **Every change is undoable.** Before any change the old file is copied to
  `.history/<path>/<time>-<id>`. Remotely Save never syncs paths that start with `.`,
  so these copies stay on the server.
- **Limit of the free plugin:** if a device edits a note and the server edits it
  before that device syncs, Remotely Save keeps one whole copy (the newer, with
  Accurate MTime on) and drops the other, with no conflict file. Server-side copies
  are in `.history/`; a merging sync plugin is planned.
- **Search covers the whole vault** through a D1 full-text index (SQLite FTS5 with the
  trigram tokenizer: case-insensitive substring matches, works for Chinese and other
  text without spaces). Writes made here update it at once. Sync uploads and deletes
  through `/sync/*` do too. An hourly cron run
  lists the bucket (skipping `.history/` and other hidden folders without listing
  them), compares each file's etag with the index, and re-reads only files that
  changed, so edits that bypass the Worker (Remotely Save, dashboard uploads) and any
  failed index update reach search within the hour. A run
  reads at most 200 changed files; a bigger backlog (the first build) continues on the
  next runs, and until one run has covered every file, search falls back to scanning
  the 200 most recent notes in R2. A failed index update never fails a write.
- **Reindex now:** open `https://<host>/reindex` (signed in through Access) and press
  the button. The page runs one 200-file batch per request until nothing is pending, so
  a full rebuild takes minutes instead of hours of cron runs, and every request stays
  inside the free plan's limits. `POST /reindex` runs a single batch and answers its
  numbers as JSON (`indexed`, `removed`, `pending`, `done`).
- Stateful: the bucket holds the vault; the D1 index can be rebuilt from it at any
  time (delete its tables, the next cron run rebuilds them).

## Running it

### 1. Bucket and devices

1. Cloudflare dashboard > R2: create the bucket (`obsidian-kb`), and an R2 API token
   with **Object Read & Write** on that bucket.
2. In Obsidian on each device, install **Remotely Save**, choose **S3 or compatible**:
   endpoint `https://<account-id>.r2.cloudflarestorage.com`, region `auto`, bucket,
   keys, **Path-Style** URLs, **Use Accurate MTime: Enable**, encryption password
   **empty**, Bypass CORS on, auto run every 1 to 5 minutes, sync on save.
   Details and the tests we ran: [docs/step1-sync-test.md](docs/step1-sync-test.md).

### 2. Worker

1. `npx wrangler login && npx wrangler deploy` (or push to `main`, see CI below).
   The first deploy creates the D1 database `obsidian-vault-index` (wrangler 4.45+
   provisions it by name; or create it first with `npx wrangler d1 create
   obsidian-vault-index`). The Worker creates its tables on the first cron run.
2. Workers > `obsidian-vault-mcp` > Settings > Domains & Routes: add a custom domain,
   e.g. `obsidian-mcp.example.com`. `workers.dev` and preview URLs stay off.
3. Zero Trust > Access > Applications: add a self-hosted application for that
   hostname (same policy as the other MCP servers, e.g. "Cloudflare account members").
   Copy its **AUD tag**.
4. Workers > `obsidian-vault-mcp` > Settings > Variables and Secrets: set the variables
   in the table below. Deploys keep them (`keep_bindings`).

| Variable | Default | Meaning |
|---|---|---|
| `CF_ACCESS_TEAM_DOMAIN` | (required) | `myteam.cloudflareaccess.com` |
| `CF_ACCESS_AUD` | (required) | The Access application's AUD tag (comma-separated for several) |
| `ALLOW_WRITES` | `false` | `true` turns the write tools on; otherwise they answer `WRITES_DISABLED` (`dry_run` still works) |
| `OBSIDIAN_VAULT` | unset | Vault name as shown in Obsidian; adds `obsidian://open?...` links to results |
| `SYNC_ENABLED` | `false` | `true` turns on the `/sync/*` API for the [ObsidianVaultSync](https://github.com/ShaneQi/ObsidianVaultSync) plugin (service tokens only) |

The bindings (`VAULT` → R2 `obsidian-kb`, `SEARCH` → D1 `obsidian-vault-index`) and
the hourly cron trigger (`0 * * * *`) are in `wrangler.toml`.

### 3. Connect Claude

- claude.ai / Desktop / mobile: Settings > Connectors > Add custom connector >
  `https://<host>/mcp`, then sign in through Access.
- Claude Code: `claude mcp add --transport http obsidian https://<host>/mcp`.

Verify:

```sh
curl https://<host>/health          # ok
curl -X POST https://<host>/mcp     # stopped by Access
```

## Authentication

Cloudflare Access decides who gets in. The Worker verifies the Access JWT itself on
every `/mcp` and `/sync/*` request with the shared [`src/access.js`](src/access.js) (byte-identical
to MoinMoinMCP and OFCloudMCP): RS256 only, `kid` from
`https://<team>/cdn-cgi/access/certs`, `iss`, `aud`, `exp`/`nbf` with 60 s leeway.
Missing settings answer `500`; no or bad token answers `401` and logs
`access denied: …`. `/`, `/health` and `/healthz` are open and reveal nothing.

`CF_ACCESS_TEAM_DOMAIN` is under Zero Trust > Settings > Custom Pages (team domain);
`CF_ACCESS_AUD` is on the Access application's Overview tab.

## Endpoints

| Path | Auth | |
|---|---|---|
| `POST /mcp` | Access | MCP, stateless Streamable HTTP, JSON responses |
| `GET /sync/manifest` | Access service token + `SYNC_ENABLED` | Every synced file: path, etag, size, mtime |
| `GET /sync/file?path=` | same | File bytes; `ETag` and `X-Mtime` headers |
| `PUT /sync/file?path=` | same | Write with `If-Match: <etag>` or `If-None-Match: *` (create); optional `X-Mtime` (seconds). `412` + current etag if the file changed |
| `DELETE /sync/file?path=` | same | Delete with `If-Match: <etag>`; `412` if it changed |
| `GET /reindex` | Access, a person | Page that rebuilds the search index in 200-file batches until done |
| `POST /reindex` | Access, a person | One batch; JSON `indexed`, `removed`, `pending`, `done` |
| `GET /health`, `/healthz`, `/` | none | `ok` / a one-line description |

## Sync API (ObsidianVaultSync plugin)

The [ObsidianVaultSync](https://github.com/ShaneQi/ObsidianVaultSync) plugin replaces
Remotely Save: it merges concurrent edits (3-way merge on the device) instead of keeping
the newer file. The Worker side ([`src/sync.js`](src/sync.js)) only lists, reads and
writes with etag conditions, so no change is overwritten unseen. Sync writes keep
Remotely Save's `mtime`/`ctime` metadata and copy the old version to `.history/`
(reason `sync` or `sync-delete`), so `list_note_versions` covers them too.

Setup:

1. Zero Trust > Access > Service credentials > **Service Tokens**: create one per device
   (for example `obsidian-mac`, `obsidian-iphone`). Copy the Client ID and Secret.
2. Zero Trust > Access > Applications > this Worker's application > Policies: add a
   policy with action **Service Auth** that includes those service tokens.
3. Set `SYNC_ENABLED=true` on the Worker.
4. Put the host, Client ID and Secret in the plugin's settings on each device.

`/sync/*` refuses people's sign-ins (`403`): only a JWT that Access issued for a
service token (no `email`, a `common_name`) gets in. `ALLOW_WRITES` does not apply to
sync; it gates only the MCP write tools.

## Workers in this repo

One codebase (`src/`), three Workers, each with its own config, all deployed by
[`deploy.yml`](.github/workflows/deploy.yml). They bind the same R2 bucket and D1 index and
share the vault code, so every write from any of them gets the same etag check,
`.history/` backup and search index update.

| Worker | Config | Entry | Serves | Auth |
|---|---|---|---|---|
| `obsidian-vault-mcp` | `wrangler.toml` | `src/index.js` | `/mcp` on obsidian-vault-mcp.shaneqi.com (custom domain), plus the index cron | Access, people (app oauth-manager) |
| `obsidian-vault-sync` | `wrangler.sync.toml` | `src/sync-worker.js` | `/sync/*` on its own hostname (e.g. obsidian-vault-sync.shaneqi.com) | Access service tokens ("Service tokens" app), `SYNC_ENABLED` |
| `obsidian-vault-web` | `web/wrangler.toml` | `web/src/index.js` | the web editor on its own hostname (e.g. obsidian-vault-web.shaneqi.com) | Access, people (its own app) |

The editor's page and setup are in [web/README.md](web/README.md). Its API
([`src/web-api.js`](src/web-api.js)) is the `/sync/*` API unchanged plus
`GET /web/search?q=`, `POST /web/move` (`{"from","to"}`), `GET /web/versions?path=` and
`GET /web/version?path=&id=`, run inside the editor Worker. The root package stays
dependency-free; the editor's browser libraries live in `web/package.json`.

Moving `/sync/*` to its own Worker without a gap for devices:

1. Deploy (merge). `obsidian-vault-sync` is created with no domain; the MCP Worker still
   answers `/sync/*` on its hostname, so devices keep syncing.
2. Workers > `obsidian-vault-sync` > Settings > Domains & Routes: add a custom domain,
   for example `obsidian-vault-sync.shaneqi.com`.
3. Zero Trust > Access > Applications > "Service tokens": add that hostname as a
   destination (any path), or create a new self-hosted app for it with a **Service Auth**
   policy that includes the device service tokens.
4. On `obsidian-vault-sync`, set `CF_ACCESS_TEAM_DOMAIN`, `CF_ACCESS_AUD` (that app's AUD)
   and `SYNC_ENABLED=true`. Check: `https://obsidian-vault-sync.shaneqi.com/health` says `ok`.
5. In the ObsidianVaultSync plugin settings on each device, change the server URL to the
   new hostname. The service token stays the same.
6. When every device has moved, remove the `/sync` code path from `src/index.js` and the
   `/sync/*` destination from the old Access app.

## Data notes from real use

(Also in the MCP `instructions`.)

- Paths are vault-relative with the extension: `Daily/2026-12-14.md`.
- Keep YAML front matter, `[[wikilinks]]` and `#tags`; `move_note` doesn't update links.
- Remotely Save's default "abort if 50% of files change" protection stops syncs in a
  tiny vault after one server edit; raise it while testing.
- With "Use Accurate MTime" off, the plugin compares upload times, so an offline
  edit loses to anything uploaded before it syncs. Turn it on.
- Accurate MTime costs one R2 read per file per sync: at 1-minute syncs, about 700
  notes reach the 10 M free reads a month. Sync every 5 minutes for larger vaults.
- `search_notes`: every word of the query must appear in the path or text (substring,
  case-insensitive; `"quoted phrase"` for exact text); words of 3+ characters use the
  index and rank results by relevance, shorter words are checked with `LIKE`.
- Free-plan cost of the index at 1,000 notes: each cron run reads ~1,000 D1 rows and
  makes 1 + (top-level folders) R2 list calls, about 290 k rows/day (limit 5 M) and
  ~90 k list calls/month (Class A limit 1 M, shared with Remotely Save's own listing).
  Re-indexing a note writes a few rows (limit 100 k/day).

## Troubleshooting

| Message | Fix |
|---|---|
| `Server is missing its Cloudflare Access settings` | Set `CF_ACCESS_TEAM_DOMAIN` and `CF_ACCESS_AUD` |
| `Server configuration error: ALLOW_WRITES must be true or false` | Fix the variable |
| `Server configuration error: the VAULT R2 bucket binding is missing` | Check `wrangler.toml` and the bucket name |
| `WRITES_DISABLED: …` | Set `ALLOW_WRITES=true` |
| `CHANGED: '…' changed since version …` | The note changed (a device synced); read it again |
| `HIDDEN_PATH: …` | Paths starting with `.` aren't synced; pick another path |
| `search_notes` says "index not ready" | The cron hasn't covered every file yet (200 per run), or the `SEARCH` binding is missing; check the Worker's logs for `search index:` lines |
| `/sync/*` answers `Sync is turned off` | Set `SYNC_ENABLED=true` |
| `/sync/*` answers `Sync needs an Access service token` | The plugin's Client ID/Secret are missing, or the Access app lacks a Service Auth policy |
| Edit not on the phone | It arrives on the phone's next sync; check Remotely Save's protection ratio |

## Continuous integration

`.github/workflows/deploy.yml`: every push to `main` (except Markdown-only) runs
`npm test` and then `wrangler deploy`. Repository secrets: `CLOUDFLARE_API_TOKEN`
("Edit Cloudflare Workers" template, plus **D1 Edit** if the database should be
created by a CI deploy) and `CLOUDFLARE_ACCOUNT_ID`.

## Maintainer notes

| File | What |
|---|---|
| `src/index.js` | Routes, `/health`, Access check, config check, cron (`scheduled`) |
| `src/access.js` | Shared Access JWT verification (keep identical to the other repos) |
| `src/mcp.js` | Stateless JSON-RPC: `initialize` (with instructions), `ping`, `tools/list`, `tools/call` |
| `src/tools.js` | Tool definitions, argument checks, `ALLOW_WRITES`, results, per-call log line |
| `src/vault.js` | R2 operations, version checks, `.history/` copies, search (index or scan) |
| `src/sync.js` | Sync API for the ObsidianVaultSync plugin: manifest, conditional file read/write/delete |
| `src/search-index.js` | D1 schema, index updates, cron reconcile, FTS queries |
| `src/errors.js` | `UserError`: messages with a code prefix, shown to Claude |
| `scripts/r2-edit.mjs` | Edit the bucket over the S3 API (no packages) for sync tests |
| `test/` | `node --test`; in-memory R2 fake, D1 fake on `node:sqlite` (FTS5), Access JWT helper |

Remotely Save behaviour this relies on (verified in its source, v0.5.25, and on a Mac
and iPhone in Dec 2026; recheck when upgrading the plugin):

- Remote change detection: `LastModified` + size against its last-sync record;
  with Accurate MTime, a `HeadObject` per file reading `mtime`/`MTime` metadata
  (seconds; values ≥ 10¹² are read as milliseconds).
- Paths with any segment starting with `.` are skipped on both sides; `_` paths are
  skipped unless "sync underscore items" is on; `_remotely-save-metadata-on-remote.*`
  is its own.
- Free conflict handling keeps the newer (or larger) whole file; no merge.

## Development

```sh
npm test                 # node --test, no dependencies
npm run dev              # wrangler dev; put CF_ACCESS_* in .dev.vars
npx wrangler dev --test-scheduled   # then curl localhost:8787/__scheduled to run a reconcile
npx @modelcontextprotocol/inspector   # against http://localhost:8787/mcp
```

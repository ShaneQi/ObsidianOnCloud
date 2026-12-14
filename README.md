# ObsidianOnCloud

A free way to keep an Obsidian vault in the cloud, synced to every device, and readable
and writable by AI agents through an MCP server.

```
Obsidian (Mac, iPhone, ...) --Remotely Save plugin--> R2 bucket (plain .md files) <--R2 binding-- MCP Worker <-- AI agents
```

- **Devices** sync with the free [Remotely Save](https://github.com/remotely-save/remotely-save)
  plugin (S3 mode, no encryption) to a Cloudflare R2 bucket. Setup and test notes:
  [docs/step1-sync-test.md](docs/step1-sync-test.md).
- **Agents** connect to the Worker in [`worker/`](worker), which reads and writes the same bucket.

Everything fits in Cloudflare's free tiers for a typical vault.

## Deploy the MCP Worker

```sh
cd worker
npm install
npx wrangler login
npx wrangler kv namespace create OAUTH_KV     # paste the id into wrangler.jsonc
npx wrangler secret put OWNER_PASSWORD        # password for the sign-in page
npx wrangler secret put MCP_TOKEN             # optional: static token for scripts/CLIs
npx wrangler deploy
```

The bucket name is set in `worker/wrangler.jsonc` (`obsidian-kb`).

Connect a client to `https://<worker>.<subdomain>.workers.dev/mcp`:

- **Claude (web/desktop/mobile)**: Settings > Connectors > Add custom connector, paste the URL.
  A sign-in page asks for `OWNER_PASSWORD`.
- **Claude Code**: `claude mcp add --transport http vault https://.../mcp`
  (OAuth), or add `--header "Authorization: Bearer $MCP_TOKEN"`.

## Tools

| Tool | What it does |
|------|--------------|
| `list_notes` | Files and subfolders of a folder (optionally recursive) |
| `read_note` | Content plus a `version` |
| `search_notes` | Name and text search (most recently changed 200 notes; full-text index is planned) |
| `write_note` | Create, or replace a whole note given its current `version` |
| `append_note` | Add text at the end |
| `replace_in_note` | Replace text that matches once (or all matches) |
| `move_note` | Move or rename (links are not rewritten) |
| `delete_note` | Delete (a copy is kept) |
| `list_note_versions` / `read_note_version` / `restore_note_version` | Undo any change made through the server |

## How it stays compatible with Remotely Save

- Each write sets the `mtime` metadata the plugin uses, so devices see it as a new edit
  in both its default and "Use Accurate MTime" modes.
- Before any change the old file is copied to `.history/<path>/<time>`. Paths starting
  with `.` are never synced by the plugin, so these copies stay on the server.
- Writes are conditional on the version the server last saw, so an agent never
  overwrites a newer copy that is already in R2. Edits still on a device that hasn't
  synced yet can't be seen; if both change the same note, Remotely Save keeps the newer
  one. The `.history/` copy covers the server side of that.

## Development

```sh
cd worker
printf 'OWNER_PASSWORD=test-pass\nMCP_TOKEN=test-token\n' > .dev.vars
npx wrangler dev                      # local R2 + KV
MCP_TOKEN=test-token node test/smoke.mjs
node test/oauth.mjs
```

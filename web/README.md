# Web editor (obsidian-vault-web)

A web editor for the Obsidian vault in R2: its own free Cloudflare Worker,
`obsidian-vault-web`, on its own hostname behind Cloudflare Access, built from this
folder. It binds the same R2 bucket and D1 index as the MCP and sync Workers and runs
the same vault code from [`../src`](../src) in-process, so edits made here merge with
edits from devices and Claude instead of overwriting them.

## What it does

- File tree with a name filter, and full-text search through the vault's D1 index.
- Markdown editor (CodeMirror 6) with `[[` link completion, plus a preview with
  wikilinks, `![[embeds]]` (images, audio, video, PDF), `#tags`, `==highlights==`,
  callouts, properties (front matter) and clickable task checkboxes.
  Edit, Read, and side-by-side Split views. Works on phones (the file list becomes a drawer).
- Canvases (`.canvas`) open as a board in Read view: cards at their positions, groups,
  connections with arrows, colours and labels, zoom and Fit. Text cards are rendered as
  Markdown, file cards link to (or show) their file. The JSON is edited in Edit view.
- Bases (`.base`) open as their views in Read view: table, cards (with `image`) and list;
  other view types (kanban, map, a plugin's) are shown as a table. Filters (and / or /
  not, global and per view), formulas, `order`, `sort`, `groupBy`, `limit`, summaries and
  `displayName`s are evaluated over every file in the vault, with the expression language's
  operators, date arithmetic, `file.*` properties and functions (`hasTag`, `inFolder`,
  `hasLink`, `if`, `date`, `now`, `link`, text, number, list and date methods). Notes'
  properties, tags and links come from the search index ([`../src/note-meta.js`](../src/note-meta.js)),
  so a base needs the index built. Whatever a base uses that isn't supported is listed
  above the view instead of failing. The YAML is edited in Edit view.
- Saves automatically about a second after you stop typing (or `Ctrl/Cmd+S`).
- New note, rename or move (links to the note in other notes and canvases are updated, as
  in Obsidian), delete, download, version history with restore, and
  Rebuild search index (in the ⋯ menu).
- Upload any file (images, PDFs, audio, anything): the ⤒ button or Upload files… in the
  ⋯ menu (asks for the folder), or drop files on a folder in the file list. Dropping or
  pasting files into an open note uploads them as attachments and embeds them
  (`![[name.png]]`; pasted images are named `Pasted image 20261216014500.png`, as
  Obsidian does). An open image or PDF can be swapped with Replace file… (the old one
  stays in version history). Uploads never replace a file: a taken name becomes
  `name 1.png`. Up to 50 MB per file.
- File names stay valid on every device: an upload or a rename whose name has
  `\ / : * ? " < > |` is saved with `-` in their place (`W:EGFR.pdf` becomes `W-EGFR.pdf`),
  and the page says so.
- Change log (⋯ menu, or `#:changes`): every create, update, delete and move in the last
  90 days, newest first and grouped by day, with where it came from (Claude, Vault Merge
  Sync, the web editor, an upload link, the hourly name fix, or outside the server).
  Filter by where from, kind of change, and file or folder. Before opens the copy kept
  before an update or delete, so a deleted note can be brought back from the log. Needs
  the SEARCH D1 binding (the log lives beside the search index).
- Picks up changes from other devices every 30 seconds and when the tab comes back.

Shortcuts: `Alt+N` new note, `Ctrl/Cmd+O` files, `Ctrl/Cmd+Shift+F` search,
`Ctrl/Cmd+E` switch between Edit and Read, `Ctrl/Cmd+F` find in the note.

## How saving stays safe

Every write sends the version (etag) the page last loaded. If a device or Claude
changed the note since, the vault API refuses the write (`412`), the page fetches
the newer text, merges it with your edits using the same 3-way line merge as the
plugin ([`src/client/merge.js`](src/client/merge.js), copied from the plugin's
`src/merge.ts`), and saves the result. Lines that both sides changed differently stay
in the note between `<<<<<<< web` / `>>>>>>> server` markers, as the plugin does.
Every overwrite and delete keeps the old version in `.history/`, so Version history
can bring it back.

Unsaved edits are also kept in the browser's localStorage until the server has them.
If the tab closes or the Access session expires mid-edit, they are merged back in the
next time you open the note.

## How it fits together

```
browser ──Access (your sign-in)──────▶ obsidian-vault-web  (web/)      ─┐
devices ──Access (service token)─────▶ obsidian-vault-sync (/sync/*)   ─┼─▶ src/ vault code ─▶ R2 obsidian-kb, D1 index
Claude  ──Access (your sign-in)──────▶ obsidian-vault-mcp  (/mcp)      ─┘
```

Three Workers, one codebase: every write goes through the same `sync.js` / `vault.js`
code with R2 conditional puts, so none can overwrite another's change unseen.

| Browser path | Vault API (`../src/web-api.js`) |
|---|---|
| `GET /api/manifest` | `/sync/manifest` |
| `GET/PUT/DELETE /api/file?path=` | `/sync/file?path=` (`If-Match`, `If-None-Match: *`, `X-Mtime`) |
| `GET /api/search?q=` | `/web/search` (search_notes) |
| `POST /api/move` | `/web/move` (move_note) |
| `GET /api/versions?path=`, `/api/version?path=&id=` | `/web/versions`, `/web/version` |
| `POST /api/reindex` | `/web/reindex` (one search index batch) |
| `GET /api/notes-meta?after=` | `/web/notes-meta` (front matter, tags and links of every note, 100 a page, for Bases) |
| `GET /api/changes?path=\|folder=&source=&op=&before=&limit=` | `/web/changes` (list_changes, for the change log page) |
| `GET /api/config` | answered here: `{ vault, user, attachmentFolder, maxUploadBytes }` |

## Open-in-Obsidian links (`/open`)

`GET /open?vault=KB&file=Daily/Today.md` is a small page that sends the browser on to
`obsidian://open?vault=KB&file=Daily/Today.md`, so the note opens in the Obsidian app,
with an "Open in Obsidian" button and an "Open in the web editor instead" link as
fallbacks. Chat apps such as Claude only make https links tappable, so the MCP server
returns these links in its `url` fields when its `WEB_URL` variable is set.

It is the one page here without a sign-in: it reads nothing from the vault and shows
only the vault name and path that its own URL already holds, and it is a page in the
browser that opens an app on that device, which can only open notes that are already
there. The Worker serves it without checking the Access JWT. For a tap to open Obsidian
at once, without an Access sign-in first (the Claude app's in-app browser doesn't keep
the Access cookie), add a second Access application for the path
`obsidian-vault-web.shaneqi.com/open` with a single **Bypass** policy (Include:
Everyone). Without it, the link still works after the Access sign-in.

## Security

- Cloudflare Access in front (except `/open`, see above), and the Worker verifies the Access JWT itself
  (the shared [`../src/access.js`](../src/access.js)), so a
  request that skips Access is refused. Only a person's sign-in is accepted, not a
  service token. `run_worker_first` puts the static files behind the same check.
- Requests that change something must send `X-Requested-With: vault-web`, which
  another site can't send without a CORS preflight that this Worker never answers.
- Only the sync headers reach the vault API; cookies and the JWT do not.
- The page has a strict Content Security Policy (scripts from this origin only).
  Note HTML is sanitized with DOMPurify before it is shown. Raw vault files are
  served with `Content-Security-Policy: sandbox` and `nosniff`, so an SVG or HTML file
  in the vault can't run script here.

## Setup

1. Merge to `main`: the repo's deploy workflow tests and deploys all three Workers with
   the existing `CLOUDFLARE_API_TOKEN` / `CLOUDFLARE_ACCOUNT_ID` secrets.
2. Workers & Pages > `obsidian-vault-web` > Settings > Domains & Routes: add a custom
   domain, for example `obsidian-vault-web.shaneqi.com`.
3. Zero Trust > Access > Applications: put that domain behind an application whose
   policy allows people (here it is a destination of `oauth-manager`, the MCP Worker's
   app). Copy that app's **Application Audience (AUD) tag**.
4. On `obsidian-vault-web`, set the variables `CF_ACCESS_TEAM_DOMAIN` (e.g.
   `young-mouse-0b47.cloudflareaccess.com`), `CF_ACCESS_AUD` (the AUD from step 3) and, optionally,
   `VAULT_NAME` (shown in the header, e.g. `KB`), and optionally `ATTACHMENT_FOLDER`:
   where dropped and pasted attachments go, with the values of Obsidian's "Default
   location for new attachments": `/` the vault root (the default, like Obsidian's),
   `./` next to the note, `./assets` a subfolder next to the note, or a folder such as
   `Attachments`. Obsidian's own setting lives in `.obsidian/`, which doesn't sync, so
   set it here to match.

`workers_dev` and preview URLs stay off, so the custom domain behind Access is the only
way in. Variables live in the dashboard and `keep_bindings` keeps them across deploys.

Cost: one more Worker plus static assets, on the free plan. Static
asset requests are free; each API call is one Worker request.

## Development

```
cd web
npm install
npm test          # node --test: Worker routing and auth, Markdown rendering, merge
npm run build     # bundles src/client/ into public/app.js (esbuild)
npx wrangler dev  # local R2 and D1
```

Layout:

```
web/src/index.js           Worker: Access check, /open page, /api/* -> ../src/web-api.js, static assets
web/src/client/app.js      the editor page: tree, editor, saving and merging, search, history
web/src/client/markdown.js Obsidian-flavoured Markdown rendering and link resolution
web/src/client/merge.js    3-way line merge (copy of ObsidianVaultSync src/merge.ts)
web/src/client/canvas.js   .canvas read view
web/src/client/bases.js    .base read view: YAML, filters, the expression language, views
web/public/                index.html, style.css; app.js is built
web/test/                  node --test
```

Dependencies are browser-only and bundled at build time: CodeMirror 6 (editor),
marked (Markdown), DOMPurify (sanitizing), node-diff3 (merge, as in the plugin),
yaml (Bases and note properties).
The Worker code adds none, and the repo's root package stays dependency-free.

Canvases and bases are read-only views: editing a card or a view's settings is done in
the file's text (Edit view), not by dragging or menus.

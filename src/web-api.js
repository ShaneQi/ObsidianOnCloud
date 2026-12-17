// API for the web editor Worker (web/src/index.js), which runs this code
// in-process after checking the person's Access sign-in; there is no auth
// check here.
//
// File reads and writes are the /sync API (src/sync.js), unchanged: etag
// conditions, .history/ backups and search index updates work the same as for
// the plugin, so a web edit can never overwrite a device's change unseen.
// On top of that:
//
//   GET  /web/search?q=Q[&folder=F][&limit=N]   search_notes (D1 index or scan)
//   POST /web/move   {"from": P, "to": Q[, "updateLinks": false]}
//                                               move_note (updates links to it)
//   GET  /web/versions?path=P                   list_note_versions
//   GET  /web/version?path=P&id=ID              read_note_version
//   POST /web/reindex                           one search index rebuild batch
//   GET  /web/notes-meta[?after=ID]             front matter, tags and links of every
//                                               note, a page at a time (Bases views)
//   GET  /web/changes[?path=P|folder=F][&source=S][&op=O][&since=T][&until=T]
//                    [&before=NEXT][&limit=N]   list_changes (the change log page)
import { changeFilters } from "./change-log.js";
import { UserError } from "./errors.js";
import { notesMetaPage } from "./note-meta.js";
import { reindexBatch } from "./reindex.js";
import { handleSync } from "./sync.js";
import { Vault, folderPrefix, normalizePath } from "./vault.js";

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8" } });

const notAllowed = (allow) => new Response("Method not allowed\n", { status: 405, headers: { Allow: allow } });

/** `changes`: the caller's ChangeLog (labelled web or upload), or null. */
export async function handleWebApi(request, bucket, index = null, now = () => new Date(), changes = null) {
  const url = new URL(request.url);
  if (url.pathname.startsWith("/sync/")) return handleSync(request, bucket, index, now, changes);
  if (url.pathname === "/web/reindex") return reindexBatch(request, bucket, index);
  const vault = new Vault(bucket, now, index, changes);
  const q = (name) => url.searchParams.get(name);
  try {
    switch (url.pathname) {
      case "/web/search": {
        if (request.method !== "GET") return notAllowed("GET");
        const limit = Math.min(Math.max(Number(q("limit")) || 30, 1), 100);
        return json(await vault.search(q("q") ?? "", q("folder"), limit));
      }
      case "/web/move": {
        if (request.method !== "POST") return notAllowed("POST");
        const body = await request.json().catch(() => null);
        if (typeof body?.from !== "string" || typeof body?.to !== "string") {
          throw new UserError("INVALID_ARGUMENTS: send {\"from\": path, \"to\": path}");
        }
        return json(await vault.move(body.from, body.to, false, { updateLinks: body.updateLinks !== false }));
      }
      case "/web/notes-meta": {
        if (request.method !== "GET") return notAllowed("GET");
        const page = await notesMetaPage(index, Math.max(Number(q("after")) || 0, 0));
        return json(page, page.error ? 409 : 200);
      }
      case "/web/changes": {
        if (request.method !== "GET") return notAllowed("GET");
        if (!changes) return json({ error: "NO_CHANGE_LOG: the server has no SEARCH D1 database, where the change log is kept" }, 409);
        const filters = changeFilters({
          source: q("source"), op: q("op"), since: q("since"), until: q("until"), before: q("before"), limit: q("limit"),
          path: q("path") ? normalizePath(q("path")) : undefined,
          folder: q("folder") ? folderPrefix(q("folder")) || undefined : undefined,
        });
        return json(await changes.list(filters));
      }
      case "/web/versions":
        if (request.method !== "GET") return notAllowed("GET");
        return json({ versions: await vault.versions(q("path") ?? "") });
      case "/web/version":
        if (request.method !== "GET") return notAllowed("GET");
        return json(await vault.readVersion(q("path") ?? "", q("id")));
      default:
        return new Response("Not found\n", { status: 404 });
    }
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, /^NOT_FOUND/.test(e.message) ? 404 : 400);
    throw e;
  }
}

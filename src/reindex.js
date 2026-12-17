// One batch of the search index rebuild, shared by every Worker that offers a
// reindex: the sync Worker's /sync/reindex
// (plugin button) and the web editor's /api/reindex (menu item). A batch is
// what one cron run does: re-read up to 200 changed files. Callers repeat it
// until `done`, so each request stays inside the free plan's limits.
import { Vault } from "./vault.js";

/** POST only; answers { files, indexed, removed, pending, done } as JSON. */
export async function reindexBatch(request, bucket, index) {
  if (request.method !== "POST") {
    return new Response("Method not allowed\n", { status: 405, headers: { Allow: "POST" } });
  }
  if (!index) return Response.json({ error: "The SEARCH D1 binding is missing; there is no index to build." }, { status: 500 });
  const started = Date.now();
  const stats = await index.reconcile(new Vault(bucket), { label: "rebuild batch" });
  console.log(
    `search index (on demand): ${stats.files} files, ${stats.indexed} indexed, ${stats.removed} removed, ` +
    `${stats.pending} pending (${Date.now() - started} ms)`,
  );
  return Response.json({ ...stats, done: stats.pending === 0 }, { headers: { "Cache-Control": "no-store" } });
}

// Keeping the D1 search index in step with the bucket, for the sync Worker
// (src/sync-worker.js): its hourly cron runs one reconcile, and /reindex runs
// batches on demand for a person signed in through Access.
import { reindexPage } from "./reindex-page.js";
import { SearchIndex } from "./search-index.js";

const searchIndex = (env) => (env.SEARCH && typeof env.SEARCH.prepare === "function" ? new SearchIndex(env.SEARCH) : null);

/** One cron run (or one /reindex batch): index what changed in the bucket since the last run. */
export async function reconcile(env) {
  const index = searchIndex(env);
  if (!index) {
    console.warn("search index: no SEARCH D1 binding; nothing to do");
    return null;
  }
  const started = Date.now();
  const stats = await index.reconcile(env.VAULT);
  console.log(
    `search index: ${stats.files} files, ${stats.indexed} indexed, ${stats.removed} removed, ` +
    `${stats.pending} pending (${Date.now() - started} ms)`,
  );
  return stats;
}

/**
 * GET /reindex: a page that keeps POSTing /reindex until nothing is pending.
 * POST /reindex: one batch (the cron's 200 files), answering its numbers.
 * Each batch is its own request, so each stays inside the free plan's
 * per-request limits however big the vault is. People only (not service tokens).
 */
export async function handleReindex(request, env, claims) {
  if (!claims.email) return new Response("Reindexing needs a person's Access sign-in.\n", { status: 403 });
  if (request.method === "GET") {
    return new Response(reindexPage, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (request.method !== "POST") return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, POST" } });
  const stats = await reconcile(env);
  if (!stats) return Response.json({ error: "The SEARCH D1 binding is missing; there is no index to build." }, { status: 500 });
  return Response.json({ ...stats, done: stats.pending === 0 }, { headers: { "Cache-Control": "no-store" } });
}


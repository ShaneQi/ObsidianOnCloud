// Worker entry for obsidian-vault-sync (wrangler.sync.toml): the sync API for
// the ObsidianVaultSync plugin (src/sync.js) on its own hostname. The plugin
// calls /sync/* on whatever server URL it is given. Access service tokens only
// (one per device); people's sign-ins are refused. To turn sync off, remove
// the Worker's domain or its Access app. POST /sync/reindex runs one batch
// of the search index rebuild (the plugin's "Rebuild search index" button);
// the hourly cron (wrangler.sync.toml) runs the same batch.
// /health and /sync/health need no token.
import { accessConfig, accessToken, verifyAccessJwt } from "./access.js";
import { SearchIndex } from "./search-index.js";
import { reindexBatch } from "./reindex.js";
import { handleSync } from "./sync.js";

const searchIndex = (env) => (env.SEARCH && typeof env.SEARCH.prepare === "function" ? new SearchIndex(env.SEARCH) : null);

/**
 * One cron run: index what changed in the bucket since the last run. Indexing
 * a note also records its companion front matter, which is how the cron finds
 * new, stale, moved and orphaned companions (list_companion_work).
 */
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
  // The same run keeps the companions table current (search-index.js); report what's left for the agent.
  try {
    const work = await index.companionWork();
    const counts = {};
    for (const i of work) counts[i.type] = (counts[i.type] ?? 0) + 1;
    stats.companion_work = counts;
    console.log(`companion work: ${work.length} item(s) ${JSON.stringify(counts)}`);
  } catch (e) {
    console.warn(`companion work: ${e?.message ?? e}`);
  }
  return stats;
}

const text = (body, status) => new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** A JWT that Access issued for a service token (not a person's sign-in). */
const isServiceToken = (claims) => !claims.email && typeof claims.common_name === "string" && claims.common_name !== "";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" || pathname === "/sync/health") return text("ok\n", 200);
    if (!pathname.startsWith("/sync/")) return text("Not found\n", 404);

    const config = accessConfig(env);
    if (!config) return text("Server is missing its Cloudflare Access settings (CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD).\n", 500);
    if (!env.VAULT || typeof env.VAULT.get !== "function") return text("Server configuration error: the VAULT R2 bucket binding is missing\n", 500);

    const token = accessToken(request);
    if (!token) return new Response("Unauthorized\n", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    let claims;
    try {
      claims = await verifyAccessJwt(token, config);
    } catch (e) {
      console.warn(`access denied: ${e?.message ?? e}`);
      return new Response("Unauthorized\n", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
    }
    if (!isServiceToken(claims)) return text("Sync needs an Access service token.\n", 403);

    const index = searchIndex(env);
    if (pathname === "/sync/reindex") return reindexBatch(request, env.VAULT, index);
    return handleSync(request, env.VAULT, index);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(reconcile(env));
  },
};

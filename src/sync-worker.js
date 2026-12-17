// Worker entry for obsidian-vault-sync (wrangler.sync.toml): the sync API for
// the ObsidianVaultSync plugin (src/sync.js) on its own hostname. The plugin
// calls /sync/* on whatever server URL it is given. Access service tokens only
// (one per device); people's sign-ins are refused. To turn sync off, remove
// the Worker's domain or its Access app. POST /sync/reindex runs one batch
// of the search index rebuild (the plugin's "Rebuild search index" button);
// the hourly cron (wrangler.sync.toml) first renames files whose names some
// devices can't create (fix-names.js), then runs the same batch, which also
// logs changes made outside the Workers to the change log (change-log.js),
// and last deletes change log rows older than 90 days.
// /health and /sync/health need no token.
import { accessConfig, accessToken, verifyAccessJwt } from "./access.js";
import { searchIndexFromEnv } from "./search-index.js";
import { changeLogFromEnv } from "./change-log.js";
import { reindexBatch } from "./reindex.js";
import { handleSync } from "./sync.js";
import { fixNames } from "./fix-names.js";
import { Vault, isBucket } from "./vault.js";

const searchIndex = (env, source = "sync") => searchIndexFromEnv(env, source);

/**
 * One cron run: index what changed in the bucket since the last run. Indexing
 * a note also records its companion front matter (companions table), which
 * list_companion_work compares with a live listing of the files. The work list itself is only
 * computed when the tool is called, to keep this run's CPU time small.
 */
export async function reconcile(env) {
  const index = searchIndex(env, "cron");
  if (!index) {
    console.warn("search index: no SEARCH D1 binding; nothing to do");
    return null;
  }
  const started = Date.now();
  const stats = await index.reconcile(new Vault(env.VAULT));
  console.log(
    `search index: ${stats.files} files, ${stats.indexed} indexed, ${stats.removed} removed, ` +
    `${stats.pending} pending (${Date.now() - started} ms)`,
  );
  return stats;
}

/** Deletes change log rows past their retention. Never throws. */
export async function pruneChanges(env) {
  try {
    const n = await changeLogFromEnv(env, "cron")?.prune();
    if (n) console.log(`change log: ${n} old row(s) deleted`);
  } catch (e) {
    console.warn(`change log: prune failed: ${e?.message ?? e}`);
  }
}

/**
 * The cron: fix bad names, then index (which logs changes made outside the
 * Workers), then trim the change log. A name-fix failure never stops the indexing.
 */
export async function hourly(env) {
  try {
    const r = await fixNames(env.VAULT, searchIndex(env, "cron"), undefined, changeLogFromEnv(env, "cron"));
    if (r.renamed.length || r.failed.length) console.log(`names: ${r.renamed.length} renamed, ${r.failed.length} failed`);
  } catch (e) {
    console.warn(`names: ${e?.message ?? e}`);
  }
  try {
    return await reconcile(env);
  } finally {
    await pruneChanges(env);
  }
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
    if (!isBucket(env.VAULT)) return text("Server configuration error: the VAULT R2 bucket binding is missing\n", 500);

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
    return handleSync(request, env.VAULT, index, undefined, changeLogFromEnv(env, "plugin"));
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(hourly(env));
  },
};

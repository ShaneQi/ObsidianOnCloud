// Worker entry for obsidian-vault-mcp (wrangler.toml): verifies the Cloudflare
// Access JWT (src/access.js), then serves MCP at POST /mcp. It still answers
// /sync/* (service tokens, SYNC_ENABLED) until every device uses the
// obsidian-vault-sync Worker's own hostname (src/sync-worker.js); then this
// copy is removed. /, /health and /healthz need no token.
// The cron trigger keeps the D1 search index in step with the bucket, and
// /reindex (a person's Access sign-in) runs it on demand.
import { accessConfig, accessToken, verifyAccessJwt } from "./access.js";
import { handleMcp } from "./mcp.js";
import { SearchIndex } from "./search-index.js";
import { handleSync } from "./sync.js";
import { reindexPage } from "./reindex-page.js";

export class ConfigError extends Error {}

const unauthorized = () =>
  new Response("Unauthorized\n", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });

/** Validated settings from env; throws ConfigError with the exact problem. */
export function settingsFrom(env) {
  if (!env.VAULT || typeof env.VAULT.get !== "function") {
    throw new ConfigError("the VAULT R2 bucket binding is missing (see wrangler.toml)");
  }
  const writes = (env.ALLOW_WRITES ?? "false").trim().toLowerCase();
  if (writes !== "true" && writes !== "false") throw new ConfigError("ALLOW_WRITES must be true or false");
  const sync = (env.SYNC_ENABLED ?? "false").trim().toLowerCase();
  if (sync !== "true" && sync !== "false") throw new ConfigError("SYNC_ENABLED must be true or false");
  const vaultName = (env.OBSIDIAN_VAULT ?? "").trim();
  return { allowWrites: writes === "true", syncEnabled: sync === "true", vaultName: vaultName || null };
}

/** A JWT that Access issued for a service token (not a person's sign-in). */
const isServiceToken = (claims) => !claims.email && typeof claims.common_name === "string" && claims.common_name !== "";

function serverError(e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(`configuration error: ${e.message}`);
  return new Response(`Server configuration error: ${e.message}\n`, { status: 500 });
}

/** The search index, if the SEARCH D1 binding exists (search falls back to a scan without it). */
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
async function handleReindex(request, env, claims) {
  if (!claims.email) return new Response("Reindexing needs a person's Access sign-in.\n", { status: 403 });
  if (request.method === "GET") {
    return new Response(reindexPage, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
  }
  if (request.method !== "POST") return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, POST" } });
  const stats = await reconcile(env);
  if (!stats) return Response.json({ error: "The SEARCH D1 binding is missing; there is no index to build." }, { status: 500 });
  return Response.json({ ...stats, done: stats.pending === 0 }, { headers: { "Cache-Control": "no-store" } });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" || pathname === "/healthz") return new Response("ok\n");
    if (pathname === "/") return new Response("Obsidian vault MCP connector. Use /mcp.\n");
    const sync = pathname.startsWith("/sync/");
    const reindex = pathname === "/reindex";
    if (pathname !== "/mcp" && !sync && !reindex) return new Response("Not found\n", { status: 404 });

    const config = accessConfig(env);
    if (!config) {
      return new Response("Server is missing its Cloudflare Access settings (CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD).\n", { status: 500 });
    }
    const token = accessToken(request);
    if (!token) {
      console.warn("access denied: no Cloudflare Access token");
      return unauthorized();
    }
    let claims;
    try {
      claims = await verifyAccessJwt(token, config);
    } catch (e) {
      console.warn(`access denied: ${e?.message ?? e}`);
      return unauthorized();
    }

    let settings;
    try {
      settings = settingsFrom(env);
    } catch (e) {
      return serverError(e);
    }

    if (sync) {
      if (!settings.syncEnabled) return new Response("Sync is turned off (SYNC_ENABLED).\n", { status: 403 });
      if (!isServiceToken(claims)) return new Response("Sync needs an Access service token.\n", { status: 403 });
      return handleSync(request, env.VAULT, searchIndex(env));
    }

    if (reindex) return handleReindex(request, env, claims);

    if (request.method !== "POST") {
      return new Response("Method not allowed\n", { status: 405, headers: { Allow: "POST" } });
    }
    return handleMcp(request, settings, { bucket: env.VAULT, index: searchIndex(env) });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(reconcile(env));
  },
};

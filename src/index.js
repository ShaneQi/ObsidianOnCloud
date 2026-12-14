// Worker entry: verifies the Cloudflare Access JWT (src/access.js), then
// serves MCP at POST /mcp. /, /health and /healthz need no token.
// The cron trigger keeps the D1 search index in step with the bucket.
import { accessConfig, accessToken, verifyAccessJwt } from "./access.js";
import { handleMcp } from "./mcp.js";
import { SearchIndex } from "./search-index.js";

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
  const vaultName = (env.OBSIDIAN_VAULT ?? "").trim();
  return { allowWrites: writes === "true", vaultName: vaultName || null };
}

/** The search index, if the SEARCH D1 binding exists (search falls back to a scan without it). */
const searchIndex = (env) => (env.SEARCH && typeof env.SEARCH.prepare === "function" ? new SearchIndex(env.SEARCH) : null);

/** One cron run: index what changed in the bucket since the last run. */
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

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" || pathname === "/healthz") return new Response("ok\n");
    if (pathname === "/") return new Response("Obsidian vault MCP connector. Use /mcp.\n");
    if (pathname !== "/mcp") return new Response("Not found\n", { status: 404 });

    const config = accessConfig(env);
    if (!config) {
      return new Response("Server is missing its Cloudflare Access settings (CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD).\n", { status: 500 });
    }
    const token = accessToken(request);
    if (!token) {
      console.warn("access denied: no Cloudflare Access token");
      return unauthorized();
    }
    try {
      await verifyAccessJwt(token, config);
    } catch (e) {
      console.warn(`access denied: ${e?.message ?? e}`);
      return unauthorized();
    }

    if (request.method !== "POST") {
      return new Response("Method not allowed\n", { status: 405, headers: { Allow: "POST" } });
    }
    let settings;
    try {
      settings = settingsFrom(env);
    } catch (e) {
      if (!(e instanceof ConfigError)) throw e;
      console.error(`configuration error: ${e.message}`);
      return new Response(`Server configuration error: ${e.message}\n`, { status: 500 });
    }
    return handleMcp(request, settings, { bucket: env.VAULT, index: searchIndex(env) });
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(reconcile(env));
  },
};

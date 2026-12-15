// Worker entry for obsidian-vault-sync (wrangler.sync.toml): the sync API for
// the ObsidianVaultSync plugin (src/sync.js) on its own hostname. The plugin
// calls /sync/* on whatever server URL it is given. Access service tokens only
// (one per device); people's sign-ins are refused. To turn sync off, remove
// the Worker's domain or its Access app.
// It also keeps the D1 search index in step with the bucket: an hourly cron,
// and /reindex (GET page, POST one batch) for a person's Access sign-in
// (src/reindex.js). /health and /sync/health need no token.
import { accessConfig, accessToken, verifyAccessJwt } from "./access.js";
import { SearchIndex } from "./search-index.js";
import { handleReindex, reconcile } from "./reindex.js";
import { handleSync } from "./sync.js";

const text = (body, status) => new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8" } });

/** A JWT that Access issued for a service token (not a person's sign-in). */
const isServiceToken = (claims) => !claims.email && typeof claims.common_name === "string" && claims.common_name !== "";

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" || pathname === "/sync/health") return text("ok\n", 200);
    const reindex = pathname === "/reindex";
    if (!pathname.startsWith("/sync/") && !reindex) return text("Not found\n", 404);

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
    if (reindex) return handleReindex(request, env, claims);
    if (!isServiceToken(claims)) return text("Sync needs an Access service token.\n", 403);

    const index = env.SEARCH && typeof env.SEARCH.prepare === "function" ? new SearchIndex(env.SEARCH) : null;
    return handleSync(request, env.VAULT, index);
  },

  async scheduled(controller, env, ctx) {
    ctx.waitUntil(reconcile(env));
  },
};

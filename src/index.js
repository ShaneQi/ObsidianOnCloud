// Worker entry for obsidian-vault-mcp (wrangler.toml): verifies the Cloudflare
// Access JWT (src/access.js), then serves MCP at POST /mcp. The sync API is
// the obsidian-vault-sync Worker (src/sync-worker.js) on its own hostname.
// /, /health and /healthz need no token.
// The reindex_search tool runs one search index batch on demand; the hourly
// cron that keeps the index in step lives on the sync Worker.
import { accessConfig, accessToken, verifyAccessJwt } from "./access.js";
import { handleMcp } from "./mcp.js";
import { SearchIndex } from "./search-index.js";
import { MIN_SECRET_LENGTH, validSecret } from "./upload-links.js";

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
  // Upload links (create_upload_link) need both; without them the tool says so.
  const webUrl = (env.WEB_URL ?? "").trim().replace(/\/+$/, "");
  if (webUrl && !/^https:\/\/[^/]+$/.test(webUrl)) throw new ConfigError("WEB_URL must look like https://vault-web.example.com (no path)");
  const linkSecret = (env.LINK_SECRET ?? "").trim();
  if (linkSecret && !validSecret(linkSecret)) throw new ConfigError(`LINK_SECRET must be at least ${MIN_SECRET_LENGTH} characters`);
  return { allowWrites: writes === "true", vaultName: vaultName || null, webUrl: webUrl || null, linkSecret: linkSecret || null };
}

function serverError(e) {
  if (!(e instanceof ConfigError)) throw e;
  console.error(`configuration error: ${e.message}`);
  return new Response(`Server configuration error: ${e.message}\n`, { status: 500 });
}

/** The search index, if the SEARCH D1 binding exists (search falls back to a scan without it). */
const searchIndex = (env) => (env.SEARCH && typeof env.SEARCH.prepare === "function" ? new SearchIndex(env.SEARCH) : null);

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

    if (request.method !== "POST") {
      return new Response("Method not allowed\n", { status: 405, headers: { Allow: "POST" } });
    }
    return handleMcp(request, settings, { bucket: env.VAULT, index: searchIndex(env) });
  },
};

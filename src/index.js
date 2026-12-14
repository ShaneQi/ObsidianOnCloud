// Worker entry: verifies the Cloudflare Access JWT (src/access.js), then
// serves MCP at POST /mcp. /, /health and /healthz need no token.
import { accessConfig, accessToken, verifyAccessJwt } from "./access.js";
import { handleMcp } from "./mcp.js";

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
    return handleMcp(request, settings, env.VAULT);
  },
};

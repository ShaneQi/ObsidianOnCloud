// Worker entry for obsidian-vault-companions (companions/wrangler.toml): the
// MCP server the nightly companion agent connects to. It verifies the
// Cloudflare Access JWT (src/access.js), then serves POST /mcp
// (companions/src/tools.js), the log page at / (page.js) and its data at
// GET /api/logs. Only /health needs no Access token.
//
// It shares the vault (R2 VAULT) and the search index and change log (D1
// SEARCH) with the other Workers, so its writes are indexed and logged with
// source "companion". What it has already read lives in its own D1 database
// (COMPANIONS), which nothing else uses.
import { UserError } from "../../src/errors.js";
import { accessConfig, accessToken, verifyAccessJwt } from "../../src/access.js";
import { ChangeLog } from "../../src/change-log.js";
import { searchIndexFromEnv } from "../../src/search-index.js";
import { Vault, isBucket } from "../../src/vault.js";
import { logFilters } from "./log.js";
import { PAGE } from "./page.js";
import { Companions } from "./runner.js";
import { handleMcp } from "./tools.js";

const unauthorized = () =>
  new Response("Unauthorized\n", { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
const isDb = (db) => db && typeof db.prepare === "function";

/** The bindings' problem, or null when all are there. */
export function missingBinding(env) {
  if (!isBucket(env.VAULT)) return "the VAULT R2 bucket binding is missing";
  if (!isDb(env.SEARCH)) return "the SEARCH D1 binding is missing";
  if (!isDb(env.COMPANIONS)) return "the COMPANIONS D1 binding is missing";
  return null;
}

export function companionsFromEnv(env) {
  const vault = new Vault(env.VAULT, undefined, searchIndexFromEnv(env), new ChangeLog(env.SEARCH, "companion"));
  return new Companions(vault, env.COMPANIONS);
}

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });

/** GET /api/logs: the log page's data; the same filters as list_companion_logs. */
async function logsApi(params, companions) {
  try {
    return json(await companions.log.list(logFilters(Object.fromEntries(params))));
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    console.error("companion log page: failed", e);
    return json({ error: "Could not read the log" }, 500);
  }
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (pathname === "/health" || pathname === "/healthz") return new Response("ok\n");
    if (!["/", "/mcp", "/api/logs"].includes(pathname)) return new Response("Not found\n", { status: 404 });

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

    const problem = missingBinding(env);
    if (problem) {
      console.error(`configuration error: ${problem}`);
      return new Response(`Server configuration error: ${problem} (see companions/wrangler.toml)\n`, { status: 500 });
    }
    const allowed = pathname === "/mcp" ? "POST" : "GET";
    if (request.method !== allowed && !(allowed === "GET" && request.method === "HEAD")) {
      return new Response("Method not allowed\n", { status: 405, headers: { Allow: allowed } });
    }
    const companions = companionsFromEnv(env);
    if (pathname === "/mcp") return handleMcp(request, companions);
    if (pathname === "/") return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
    return logsApi(new URL(request.url).searchParams, companions);
  },
};

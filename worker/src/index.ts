import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { createMcpHandler } from "agents/mcp/server";
import { handleAuthorize, secretEquals, type AuthEnv } from "./auth";
import { createServer } from "./mcp";

export interface Env extends AuthEnv {
  VAULT: R2Bucket;
  OAUTH_KV: KVNamespace;
  /** Optional static bearer token for clients that can't do OAuth (e.g. scripts). */
  MCP_TOKEN?: string;
}

const mcpApi = {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return createMcpHandler(() => createServer(env.VAULT), { route: "/mcp" })(request, env, ctx);
  },
};

const site = {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname === "/authorize") return handleAuthorize(request, env);
    if (url.pathname === "/") {
      return new Response(`Obsidian vault MCP server. Connect your MCP client to ${url.origin}/mcp\n`);
    }
    return new Response("Not found", { status: 404 });
  },
};

// The resource URL must be absolute, so build one provider per origin
// (workers.dev and any custom domain both work without configuration).
const providers = new Map<string, OAuthProvider<Env>>();
function providerFor(origin: string): OAuthProvider<Env> {
  let p = providers.get(origin);
  if (!p) {
    const resource = `${origin}/mcp`;
    p = new OAuthProvider<Env>({
      apiRoute: "/mcp",
      apiHandler: mcpApi,
      defaultHandler: site,
      authorizeEndpoint: "/authorize",
      tokenEndpoint: "/oauth/token",
      clientRegistrationEndpoint: "/oauth/register",
      scopesSupported: ["vault"],
      resourceMetadata: { resource, authorization_servers: [origin], resource_name: "Obsidian vault" },
      clientIdMetadataDocumentEnabled: true,
      resolveExternalToken: async ({ token, env }) =>
        env.MCP_TOKEN && (await secretEquals(token, env.MCP_TOKEN))
          ? { props: { user: "owner", via: "token" }, audience: resource }
          : null,
    });
    providers.set(origin, p);
  }
  return p;
}

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContext) {
    return providerFor(new URL(request.url).origin).fetch(request, env, ctx);
  },
} satisfies ExportedHandler<Env>;

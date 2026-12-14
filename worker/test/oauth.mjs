// OAuth flow test: dynamic registration, consent page with password, token, MCP call.
// Usage: BASE=http://localhost:8787 OWNER_PASSWORD=... node test/oauth.mjs
import { createHash, randomBytes } from "node:crypto";
const base = process.env.BASE ?? "http://localhost:8787";
const b64u = (b) => b.toString("base64url");
const check = (c, m) => { console.log(c ? "ok:" : "FAIL:", m); if (!c) process.exitCode = 1; };

const prm = await (await fetch(`${base}/.well-known/oauth-protected-resource/mcp`)).json();
check(prm.resource === `${base}/mcp`, "protected resource metadata");
const asm = await (await fetch(`${base}/.well-known/oauth-authorization-server`)).json();
check(!!asm.registration_endpoint, "authorization server metadata");
const redirect = "http://127.0.0.1:9999/cb";
const reg = await (await fetch(asm.registration_endpoint, {
  method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ client_name: "Test client", redirect_uris: [redirect], token_endpoint_auth_method: "none" }),
})).json();
check(!!reg.client_id, "client registered");
const verifier = b64u(randomBytes(32));
const challenge = b64u(createHash("sha256").update(verifier).digest());
const q = new URLSearchParams({ response_type: "code", client_id: reg.client_id, redirect_uri: redirect,
  code_challenge: challenge, code_challenge_method: "S256", state: "xyz", scope: "vault", resource: `${base}/mcp` });
const get = await fetch(`${base}/authorize?${q}`);
const html = await get.text();
const cookie = get.headers.getSetCookie().map((c) => c.split(";")[0]).join("; ");
const handle = html.match(/name="handle" value="([^"]+)"/)?.[1];
check(get.status === 200 && handle && html.includes("Test client"), "consent page shown");
const post = (password) => fetch(`${base}/authorize?${q}`, {
  method: "POST", redirect: "manual", headers: { cookie, "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ handle, scope: "vault", password, decision: "approve" }),
});
check((await post("wrong")).status === 401, "wrong password rejected");
const ok = await post(process.env.OWNER_PASSWORD ?? "test-pass");
const loc = new URL(ok.headers.get("location"));
check(ok.status === 302 && loc.searchParams.get("code"), "approved with password, got code");
const tok = await (await fetch(asm.token_endpoint, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams({ grant_type: "authorization_code", code: loc.searchParams.get("code"), redirect_uri: redirect,
    client_id: reg.client_id, code_verifier: verifier, resource: `${base}/mcp` }) })).json();
check(!!tok.access_token, "token issued");
const mcp = await fetch(`${base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${tok.access_token}`,
  "content-type": "application/json", accept: "application/json, text/event-stream" },
  body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }) });
check(mcp.status === 200 && (await mcp.text()).includes("read_note"), "MCP call with OAuth token");

// Worker entry for obsidian-vault-web (web/wrangler.toml): a web editor for
// the Obsidian vault on its own hostname and Access app. It binds the same R2
// bucket and D1 index as the other Workers in this repo and uses the same
// vault code (../../src/web-api.js -> sync.js, vault.js), so a web edit gets
// the same etag check, .history/ backup and index update as a plugin sync or
// an MCP edit.
//
// Every request first needs a person's Cloudflare Access sign-in (the JWT that
// Access adds, verified by the shared src/access.js); service tokens are
// refused. Then:
//
//   /api/config   { vault: VAULT_NAME, user: email, attachmentFolder:
//                 ATTACHMENT_FOLDER (Obsidian's "Default location for new
//                 attachments": "/" vault root, the default; "./" next to the
//                 note; "./sub" a subfolder next to it; or a folder path),
//                 maxUploadBytes }
//   /api/*        the vault API (../../src/web-api.js)
//   everything    the static editor in public/ (the ASSETS binding)
//   else
//
// /health needs no sign-in. Requests that change something must carry
// X-Requested-With: vault-web, which a page on another site can't send
// without a CORS preflight this Worker never answers.
import { accessConfig, accessToken, verifyAccessJwt } from "../../src/access.js";
import { contentType } from "../../src/content-types.js";
import { SearchIndex } from "../../src/search-index.js";
import { handleWebApi } from "../../src/web-api.js";

const CSRF_HEADER = "X-Requested-With";
const CSRF_VALUE = "vault-web";

// Browser path -> vault API path. /api/file maps to the sync API.
const API_ROUTES = {
  "/api/manifest": "/sync/manifest",
  "/api/file": "/sync/file",
  "/api/search": "/web/search",
  "/api/move": "/web/move",
  "/api/versions": "/web/versions",
  "/api/version": "/web/version",
  "/api/reindex": "/web/reindex",
};

// Uploads above this are refused: a Worker has 128 MB of memory, and
// replacing a file holds both the new and the old copy (for .history/).
export const MAX_UPLOAD_BYTES = 50_000_000;

// Request headers passed to the vault API; nothing else (no cookies, no JWT).
const FORWARD_HEADERS = ["Content-Type", "If-Match", "If-None-Match", "X-Mtime"];

/**
 * Content type for serving a vault file: images, PDF, audio and video as
 * themselves (shown in <img>/<iframe>/<audio>), text types as plain text so
 * nothing here runs as a page, unknown files as a download.
 */
export function fileType(path) {
  const type = contentType(path);
  if (type === "image/svg+xml") return type;
  if (/^text\/|json|xml/.test(type)) return "text/plain; charset=utf-8";
  return type;
}

// The editor's own page: scripts and styles from this origin only (CodeMirror
// adds inline styles), images also from the web, nothing may frame it.
const PAGE_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https:",
  "media-src 'self' blob:",
  "frame-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join("; ");

const text = (body, status, headers = {}) =>
  new Response(body, { status, headers: { "Content-Type": "text/plain; charset=utf-8", ...headers } });

/** A JWT that Access issued for a person (not a service token). */
const isPerson = (claims) => typeof claims.email === "string" && claims.email !== "";

async function signedIn(request, env) {
  const config = accessConfig(env);
  if (!config) return { error: text("Server is missing its Cloudflare Access settings (CF_ACCESS_TEAM_DOMAIN and CF_ACCESS_AUD).\n", 500) };
  const token = accessToken(request);
  if (!token) return { error: text("Unauthorized\n", 401) };
  try {
    const claims = await verifyAccessJwt(token, config);
    if (!isPerson(claims)) return { error: text("Sign in as a person to use the editor.\n", 403) };
    return { claims };
  } catch (e) {
    console.warn(`access denied: ${e?.message ?? e}`);
    return { error: text("Unauthorized\n", 401) };
  }
}

async function api(request, env, url, claims) {
  if (url.pathname === "/api/config") {
    const vault = (env.VAULT_NAME ?? "").trim() || null;
    const attachmentFolder = (env.ATTACHMENT_FOLDER ?? "").trim() || "/";
    return new Response(JSON.stringify({ vault, user: claims.email, attachmentFolder, maxUploadBytes: MAX_UPLOAD_BYTES }), {
      headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" },
    });
  }
  const target = API_ROUTES[url.pathname];
  if (!target) return text("Not found\n", 404);
  if (!["GET", "HEAD"].includes(request.method) && request.headers.get(CSRF_HEADER) !== CSRF_VALUE) {
    return text(`Missing ${CSRF_HEADER} header\n`, 403);
  }
  if (Number(request.headers.get("Content-Length")) > MAX_UPLOAD_BYTES) {
    return text(`Files over ${MAX_UPLOAD_BYTES / 1_000_000} MB can't be uploaded here.\n`, 413);
  }
  if (!env.VAULT || typeof env.VAULT.get !== "function") {
    return text("Server is missing the VAULT R2 bucket binding (see wrangler.toml).\n", 500);
  }
  const headers = new Headers();
  for (const h of FORWARD_HEADERS) {
    const v = request.headers.get(h);
    if (v != null) headers.set(h, v);
  }
  const index = env.SEARCH && typeof env.SEARCH.prepare === "function" ? new SearchIndex(env.SEARCH) : null;
  const res = await handleWebApi(new Request(`https://vault-api${target}${url.search}`, {
    method: request.method,
    headers,
    // Streamed through, so a large upload is held in memory once (by the vault API).
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
    duplex: "half",
  }), env.VAULT, index);
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "no-store");
  if (url.pathname === "/api/file" && request.method === "GET" && res.ok) {
    // Raw vault files: shown in <img>/<audio>/<iframe>, never run as a page here.
    out.headers.set("Content-Type", fileType(url.searchParams.get("path") ?? ""));
    out.headers.set("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'");
    out.headers.set("X-Content-Type-Options", "nosniff");
  }
  return out;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" || url.pathname === "/healthz") return text("ok\n", 200);

    const { error, claims } = await signedIn(request, env);
    if (error) return error;

    if (url.pathname.startsWith("/api/")) return api(request, env, url, claims);

    if (!env.ASSETS) return text("Server is missing the ASSETS binding (see wrangler.toml).\n", 500);
    const res = await env.ASSETS.fetch(request);
    const out = new Response(res.body, res);
    out.headers.set("X-Content-Type-Options", "nosniff");
    out.headers.set("Referrer-Policy", "no-referrer");
    if ((out.headers.get("Content-Type") ?? "").startsWith("text/html")) {
      out.headers.set("Content-Security-Policy", PAGE_CSP);
      out.headers.set("Cache-Control", "no-cache");
    }
    return out;
  },
};

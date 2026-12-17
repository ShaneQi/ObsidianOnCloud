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
// /health and /open need no sign-in. /open?vault=&file= is a page that sends
// the browser on to obsidian://open with the same two values, so a link the
// MCP server returns can be an https link (tappable in the Claude app) and
// still open the note in the Obsidian app. It reads nothing from the vault and
// shows only what its own URL holds. Requests that change something must carry
// X-Requested-With: vault-web, which a page on another site can't send
// without a CORS preflight this Worker never answers.
import { accessConfig, accessToken, verifyAccessJwt } from "../../src/access.js";
import { contentType } from "../../src/content-types.js";
import { searchIndexFromEnv } from "../../src/search-index.js";
import { changeLogFromEnv } from "../../src/change-log.js";
import { handleWebApi } from "../../src/web-api.js";
import { isBucket } from "../../src/vault.js";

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
  "/api/notes-meta": "/web/notes-meta",
  "/api/changes": "/web/changes",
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

/**
 * CSP for a raw vault file. Everything is sandboxed so an SVG or a mislabeled
 * file can't run as a page on this origin, except PDF: Safari shows PDFs with
 * a plugin, and both the sandbox and default-src 'none' (object-src) stop it,
 * leaving an empty grey frame. A PDF served as application/pdf with nosniff is
 * never parsed as HTML, so it only gets frame-ancestors.
 */
export function fileCsp(type) {
  if (type === "application/pdf") return "frame-ancestors 'self'";
  return "sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'";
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
  if (!isBucket(env.VAULT)) {
    return text("Server is missing the VAULT R2 bucket binding (see wrangler.toml).\n", 500);
  }
  const headers = new Headers();
  for (const h of FORWARD_HEADERS) {
    const v = request.headers.get(h);
    if (v != null) headers.set(h, v);
  }
  const index = searchIndexFromEnv(env, "web");
  const res = await handleWebApi(new Request(`https://vault-api${target}${url.search}`, {
    method: request.method,
    headers,
    // Streamed through, so a large upload is held in memory once (by the vault API).
    body: ["GET", "HEAD"].includes(request.method) ? undefined : request.body,
    duplex: "half",
  }), env.VAULT, index, undefined, changeLogFromEnv(env, "web"));
  const out = new Response(res.body, res);
  out.headers.set("Cache-Control", "no-store");
  if (url.pathname === "/api/file" && request.method === "GET" && res.ok) {
    // Raw vault files: shown in <img>/<audio>/<iframe>, never run as a page here.
    const type = fileType(url.searchParams.get("path") ?? "");
    out.headers.set("Content-Type", type);
    out.headers.set("Content-Security-Policy", fileCsp(type));
    out.headers.set("X-Content-Type-Options", "nosniff");
  }
  return out;
}

const escapeHtml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// The /open page's one script: follow the "Open in Obsidian" link at once.
const OPEN_SCRIPT = 'location.replace(document.getElementById("open").href);';
let openScriptHash;
async function openScriptCsp() {
  if (!openScriptHash) {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(OPEN_SCRIPT));
    openScriptHash = btoa(String.fromCharCode(...new Uint8Array(digest)));
  }
  return `default-src 'none'; script-src 'sha256-${openScriptHash}'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/** obsidian://open link for a vault and a vault-relative file path. */
export const obsidianLink = (vault, file) =>
  `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(file)}`;

/** GET /open?vault=&file=: a page that opens the note in the Obsidian app. */
export async function openPage(url) {
  const vault = url.searchParams.get("vault") ?? "";
  const file = (url.searchParams.get("file") ?? "").replace(/^\/+/, "");
  if (!vault || !file) return text("Usage: /open?vault=<vault name>&file=<path in the vault>\n", 400);
  const app = obsidianLink(vault, file);
  const web = `/#/${file.split("/").map(encodeURIComponent).join("/")}`;
  const name = escapeHtml(file.split("/").pop().replace(/\.md$/i, ""));
  const body = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>Open ${name} in Obsidian</title>
<style>
body{font:17px/1.5 -apple-system,system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.25rem;text-align:center;color:#222;background:#fff}
@media (prefers-color-scheme:dark){body{color:#ddd;background:#1e1e1e}a.alt{color:#9ab}}
a.btn{display:inline-block;margin:1rem 0;padding:.75rem 1.5rem;border-radius:.6rem;background:#7c3aed;color:#fff;text-decoration:none;font-weight:600}
p.path{word-break:break-all;opacity:.7;font-size:.9em}
</style></head><body>
<h1>${name}</h1>
<p class="path">${escapeHtml(vault)} / ${escapeHtml(file)}</p>
<a id="open" class="btn" href="${escapeHtml(app)}">Open in Obsidian</a>
<p><a class="alt" href="${escapeHtml(web)}">Open in the web editor instead</a></p>
<script>${OPEN_SCRIPT}</script>
</body></html>
`;
  return new Response(body, {
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": await openScriptCsp(),
      "Cache-Control": "no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex",
    },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health" || url.pathname === "/healthz") return text("ok\n", 200);
    if (url.pathname === "/open" && ["GET", "HEAD"].includes(request.method)) return openPage(url);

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

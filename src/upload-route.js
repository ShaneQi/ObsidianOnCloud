// One-time upload links, served by the MCP Worker at /upload/<token> with no
// Access sign-in (an Access Bypass policy covers that path only). The token
// (src/upload-links.js, signed by create_upload_link with LINK_SECRET or the
// key the Worker made itself) names
// one vault path, the version it may replace or none, and an expiry. GET shows
// an upload page; PUT stores the body through the sync API write (etag
// condition, .history/ backup, index update), with If-None-Match: * for a new
// file or If-Match for a replace, so each link works once.
import { searchIndexFromEnv } from "./search-index.js";
import { changeLogFromEnv } from "./change-log.js";
import { linkSecret, validSecret, verifyUploadToken } from "./upload-links.js";
import { handleWebApi } from "./web-api.js";
import { Vault, isBucket } from "./vault.js";

export const UPLOAD_PREFIX = "/upload/";
export const MAX_UPLOAD_BYTES = 50_000_000; // a Worker has 128 MB; a replace holds the old copy too
const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const LINK_HEADERS = {
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Robots-Tag": "noindex",
  "X-Content-Type-Options": "nosniff",
};
const LINK_PAGE_CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'";

const linkJson = (body, status) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...LINK_HEADERS } });

function linkPage(title, body, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<meta name="color-scheme" content="light dark"><title>${escapeHtml(title)}</title><style>` +
    `body{font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem}` +
    `code{word-break:break-all}button{font:inherit;padding:.4rem 1rem;margin-top:1rem}progress{width:100%;margin-top:1rem}.muted{opacity:.7}` +
    `</style></head><body data-max="${MAX_UPLOAD_BYTES}">${body}</body></html>`;
  return new Response(html, { status, headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": LINK_PAGE_CSP, ...LINK_HEADERS } });
}

const UPLOAD_SCRIPT = `
const f = document.getElementById("file"), b = document.getElementById("go"), p = document.getElementById("bar"), s = document.getElementById("msg");
f.onchange = () => (b.disabled = !f.files.length);
b.onclick = () => {
  const file = f.files[0];
  if (!file) return;
  const max = Number(document.body.dataset.max);
  if (file.size > max) return (s.textContent = "That file is over " + Math.round(max / 1e6) + " MB.");
  b.disabled = f.disabled = true;
  p.hidden = false;
  const x = new XMLHttpRequest();
  x.open("PUT", location.pathname);
  x.setRequestHeader("Content-Type", "application/octet-stream");
  x.upload.onprogress = (e) => e.lengthComputable && (p.value = e.loaded / e.total);
  x.onload = () => {
    if (x.status >= 200 && x.status < 300) return (s.textContent = "Uploaded. It reaches your devices on their next sync. You can close this page.");
    let why = x.responseText;
    try { why = JSON.parse(why).error; } catch {}
    s.textContent = "Upload failed: " + why;
    if (x.status !== 410) b.disabled = f.disabled = false;
  };
  x.onerror = () => ((s.textContent = "Upload failed: network error."), (b.disabled = f.disabled = false));
  x.send(file);
};`;

/** /upload/<token>: a one-time upload link. Called before any Access check. */
export async function handleUploadLink(request, env) {
  const url = new URL(request.url);
  const isGet = request.method === "GET" || request.method === "HEAD";
  if (!isGet && request.method !== "PUT") return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, PUT", ...LINK_HEADERS } });
  if (!isBucket(env.VAULT)) return linkJson({ error: "Server is missing the VAULT R2 bucket binding." }, 500);
  const vault = new Vault(env.VAULT);
  const secret = await linkSecret(env.LINK_SECRET, vault);
  if (!validSecret(secret)) return linkJson({ error: `LINK_SECRET must be at least 32 characters.` }, 500);
  let raw = "";
  try {
    raw = decodeURIComponent(url.pathname.slice(UPLOAD_PREFIX.length));
  } catch {
    /* not a token */
  }
  const link = await verifyUploadToken(secret, raw);
  if (!link) {
    return isGet
      ? linkPage("Link expired", "<h1>This upload link is invalid or has expired</h1><p>Ask for a new one.</p>", 410)
      : linkJson({ error: "GONE: this upload link is invalid or has expired" }, 410);
  }
  const current = await vault.stat(link.path);
  const spent = link.version ? current?.version !== link.version : Boolean(current);
  const usedMessage = `${link.path} ${link.version ? "changed" : "exists"} since the link was made: this link was already used`;

  if (isGet) {
    if (spent) return linkPage("Link used", `<h1>This upload link was already used</h1><p><code>${escapeHtml(link.path)}</code> ${link.version ? "changed" : "exists"} since the link was made.</p>`, 410);
    return linkPage(`Upload to ${link.path}`,
      `<h1>Upload a file</h1><p>It will be saved in the vault as <code>${escapeHtml(link.path)}</code>` +
      `${link.version ? ", replacing the current file (which stays in version history)" : ""}.</p>` +
      `<p class="muted">One upload, up to ${MAX_UPLOAD_BYTES / 1_000_000} MB, until ${escapeHtml(link.expiresAt.toUTCString())}.</p>` +
      `<input id="file" type="file"><br><button id="go" disabled>Upload</button><progress id="bar" value="0" hidden></progress><p id="msg" role="status"></p>` +
      `<script>${UPLOAD_SCRIPT}</script>`);
  }

  if (spent) return linkJson({ error: `GONE: ${usedMessage}` }, 410);
  if (Number(request.headers.get("Content-Length")) > MAX_UPLOAD_BYTES) {
    return linkJson({ error: `TOO_LARGE: files over ${MAX_UPLOAD_BYTES / 1_000_000} MB can't be uploaded` }, 413);
  }
  const headers = new Headers({ "Content-Type": "application/octet-stream", "X-Mtime": String(Date.now() / 1000) });
  if (link.version) headers.set("If-Match", `"${link.version}"`);
  else headers.set("If-None-Match", "*");
  const index = searchIndexFromEnv(env, "upload link");
  // The same write path as the plugin and the editor: etag condition, .history/ backup, index update.
  const res = await handleWebApi(new Request(`https://vault-api/sync/file?path=${encodeURIComponent(link.path)}`, {
    method: "PUT", headers, body: request.body, duplex: "half",
  }), env.VAULT, index, undefined, changeLogFromEnv(env, "upload"));
  if (res.status === 412) return linkJson({ error: `GONE: ${usedMessage}` }, 410);
  if (!res.ok) return linkJson({ error: (await res.text()).trim() }, res.status);
  const out = await res.json();
  return linkJson({ path: out.path, size: out.size, version: out.etag, action: link.version ? "replaced" : "created" }, res.status);
}

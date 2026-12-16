// One-time upload links: a URL on the web editor's host,
//   https://<web host>/f/<token>
// that lets whoever holds it write ONE vault path, once, until it expires.
// The MCP Worker signs tokens (create_upload_link); the web Worker checks
// them and stores the upload (web/src/index.js). Both share LINK_SECRET.
//
// token = base64url(JSON payload) "." base64url(HMAC-SHA256(LINK_SECRET, payload part))
// payload = { p: vault path, v: etag the file must still have (replace) or
//             null (create: the path must not exist), e: expiry (unix s) }
//
// "Once" needs no bookkeeping: a create is stored with If-None-Match: *
// and a replace with If-Match: <v>, so after one upload the condition no
// longer holds and the link is spent.
const enc = new TextEncoder();

const b64url = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const fromB64url = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4)), (c) => c.charCodeAt(0));

const hmacKey = (secret) =>
  crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

export const MIN_SECRET_LENGTH = 32;
export const validSecret = (secret) => typeof secret === "string" && secret.trim().length >= MIN_SECRET_LENGTH;

/** Signs a token for `path`; `version` (an etag) makes it a replace link. */
export async function signUploadToken(secret, { path, version = null, expiresAt }) {
  const body = b64url(enc.encode(JSON.stringify({ p: path, v: version, e: Math.floor(expiresAt.getTime() / 1000) })));
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", await hmacKey(secret.trim()), enc.encode(body)));
  return `${body}.${b64url(sig)}`;
}

/** Returns { path, version, expiresAt } for a valid, unexpired token, else null. */
export async function verifyUploadToken(secret, token, now = new Date()) {
  if (typeof token !== "string" || token.length > 4096) return null;
  const [body, sig, extra] = token.split(".");
  if (!body || !sig || extra !== undefined) return null;
  try {
    const ok = await crypto.subtle.verify("HMAC", await hmacKey(secret.trim()), fromB64url(sig), enc.encode(body));
    if (!ok) return null;
    const { p, v, e } = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    if (typeof p !== "string" || !p || (v !== null && typeof v !== "string") || !Number.isInteger(e)) return null;
    if (e * 1000 <= now.getTime()) return null;
    return { path: p, version: v, expiresAt: new Date(e * 1000) };
  } catch {
    return null;
  }
}

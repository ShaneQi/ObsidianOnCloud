// Edits vault files directly in R2 (S3 API), the same way the MCP Worker will.
// Used to check that Remotely Save on your devices picks up server-side edits.
//
// Env: R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET
//      R2_PREFIX (optional, must match Remotely Save's "remote prefix" setting)
//
// Usage:
//   npm run r2 -- ls
//   npm run r2 -- cat  "Folder/Note.md"
//   npm run r2 -- append "Folder/Note.md" "text to add"
//   npm run r2 -- put  "Folder/New note.md" "whole file content"
//   npm run r2 -- rm   "Folder/Note.md"
//   npm run r2 -- head "Folder/Note.md"
// Signs S3 requests (AWS SigV4) with WebCrypto, so the script needs no packages.

const env = (k, d) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};
const account = env("R2_ACCOUNT_ID");
const bucket = env("R2_BUCKET");
const prefix = env("R2_PREFIX", "");
const accessKeyId = env("R2_ACCESS_KEY_ID");
const secretAccessKey = env("R2_SECRET_ACCESS_KEY");

const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
const enc = new TextEncoder();
const hex = (buf) => Buffer.from(buf).toString("hex");
const sha256 = async (data) => hex(await crypto.subtle.digest("SHA-256", enc.encode(data)));
async function hmac(key, data) {
  const k = await crypto.subtle.importKey("raw", typeof key === "string" ? enc.encode(key) : key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return crypto.subtle.sign("HMAC", k, enc.encode(data));
}
const client = {
  async fetch(input, init = {}) {
    const u = new URL(input);
    const amzDate = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
    const day = amzDate.slice(0, 8);
    const headers = { ...(init.headers ?? {}), host: u.host, "x-amz-date": amzDate, "x-amz-content-sha256": "UNSIGNED-PAYLOAD" };
    const names = Object.keys(headers).map((h) => h.toLowerCase()).sort();
    const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v).trim()]));
    const query = [...u.searchParams].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
    const canonical = [init.method ?? "GET", u.pathname, query, names.map((h) => `${h}:${lower[h]}\n`).join(""), names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
    const scope = `${day}/auto/s3/aws4_request`;
    const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, await sha256(canonical)].join("\n");
    let key = await hmac(`AWS4${secretAccessKey}`, day);
    for (const part of ["auto", "s3", "aws4_request"]) key = await hmac(key, part);
    const signature = hex(await hmac(key, toSign));
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`;
    delete headers.host;
    return fetch(u, { ...init, headers });
  },
};
const base = `https://${account}.r2.cloudflarestorage.com/${bucket}`;
const url = (key) =>
  `${base}/${(prefix + key).split("/").map(rfc3986).join("/")}`;

async function req(method, key, init = {}) {
  const res = await client.fetch(key === null ? base + (init.query ?? "") : url(key), {
    method,
    ...init,
  });
  if (!res.ok && res.status !== 404) {
    throw new Error(`${method} ${key}: ${res.status} ${await res.text()}`);
  }
  return res;
}

async function get(key) {
  const res = await req("GET", key);
  return res.status === 404 ? null : res.text();
}

// Remotely Save compares LastModified (and size) with its last-sync record, so
// any PUT is seen as a remote change. We also set the same "mtime" metadata the
// plugin writes (seconds, as a string) so its "accurate mtime" mode agrees.
async function put(key, body) {
  const mtime = (Date.now() / 1000).toString();
  await req("PUT", key, {
    body,
    headers: {
      "content-type": "text/markdown; charset=utf-8",
      "x-amz-meta-mtime": mtime,
    },
  });
  console.log(`wrote ${prefix + key} (${new TextEncoder().encode(body).length} bytes, mtime ${mtime})`);
}

async function ls() {
  let token = "";
  do {
    const q = new URLSearchParams({ "list-type": "2", prefix });
    if (token) q.set("continuation-token", token);
    const xml = await (await req("GET", null, { query: `?${q}` })).text();
    for (const m of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
      const f = (t) => m[1].match(new RegExp(`<${t}>(.*?)</${t}>`))?.[1];
      console.log(`${f("LastModified")}  ${f("Size").padStart(8)}  ${f("Key")}`);
    }
    token = xml.match(/<NextContinuationToken>(.*?)<\/NextContinuationToken>/)?.[1] ?? "";
  } while (token);
}

const [cmd, key, text] = process.argv.slice(2);
switch (cmd) {
  case "ls":
    await ls();
    break;
  case "cat":
    console.log((await get(key)) ?? "(not found)");
    break;
  case "head": {
    const res = await req("HEAD", key);
    console.log(res.status, Object.fromEntries(res.headers));
    break;
  }
  case "append": {
    const cur = await get(key);
    if (cur === null) throw new Error(`${key} not found`);
    await put(key, `${cur.replace(/\n?$/, "\n")}${text}\n`);
    break;
  }
  case "put":
    await put(key, text ?? "");
    break;
  case "rm":
    await req("DELETE", key);
    console.log(`deleted ${prefix + key}`);
    break;
  default:
    console.log("commands: ls | cat <key> | head <key> | append <key> <text> | put <key> <text> | rm <key>");
}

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
import { AwsClient } from "aws4fetch";

const env = (k, d) => {
  const v = process.env[k] ?? d;
  if (v === undefined) throw new Error(`missing env ${k}`);
  return v;
};
const account = env("R2_ACCOUNT_ID");
const bucket = env("R2_BUCKET");
const prefix = env("R2_PREFIX", "");
const client = new AwsClient({
  accessKeyId: env("R2_ACCESS_KEY_ID"),
  secretAccessKey: env("R2_SECRET_ACCESS_KEY"),
  service: "s3",
  region: "auto",
});
const base = `https://${account}.r2.cloudflarestorage.com/${bucket}`;
const url = (key) =>
  `${base}/${(prefix + key).split("/").map(encodeURIComponent).join("/")}`;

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

// Sync API for the ObsidianVaultSync plugin (github.com/ShaneQi/ObsidianVaultSync).
// The plugin does the merging on the device; this side only lists, reads and
// writes files with etag conditions, so two devices can never overwrite each
// other's change unseen. The bucket layout is the same as for the MCP tools
// and Remotely Save: one plain object per vault path.
//
//   GET    /sync/manifest           every synced file: path, etag, size, mtime
//   GET    /sync/file?path=P        the file's bytes; ETag and X-Mtime headers
//   PUT    /sync/file?path=P        body = new bytes; needs If-Match: <etag>, or
//                                   If-None-Match: * to create; X-Mtime optional
//   DELETE /sync/file?path=P        needs If-Match: <etag>
//
// A failed condition answers 412 with {"etag": <current etag or null>}.
// Every overwrite and delete first copies the old version to .history/, as
// MCP edits do, so list_note_versions covers sync changes too, and every
// change updates the D1 search index at once when there is one.
import { UserError } from "./errors.js";
import { isTextFile } from "./search-index.js";
import { Vault, contentType, isHidden, normalizePath } from "./vault.js";

const json = (body, status = 200, headers = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...headers } });

const unquote = (etag) => etag?.trim().replace(/^W\//, "").replace(/^"(.*)"$/, "$1") || null;

/** mtime in seconds as Remotely Save writes it; falls back to now. */
function mtimeFrom(request, now) {
  const raw = request.headers.get("X-Mtime");
  const n = raw == null ? NaN : Number(raw);
  return Number.isFinite(n) && n > 0 ? String(n) : String(now().getTime() / 1000);
}

function syncPath(url) {
  const path = normalizePath(url.searchParams.get("path") ?? "");
  if (isHidden(path)) throw new UserError(`HIDDEN_PATH: '${path}' is not synced`);
  return path;
}

const precondition = (current) => json({ error: "CHANGED", etag: current?.etag ?? null }, 412);

export async function manifest(bucket) {
  const files = [];
  let cursor;
  do {
    const res = await bucket.list({ cursor, include: ["customMetadata"], limit: 1000 });
    for (const o of res.objects) {
      if (o.key.endsWith("/") || isHidden(o.key)) continue;
      const mtime = Number(o.customMetadata?.mtime);
      files.push({ path: o.key, etag: o.etag, size: o.size, mtime: Number.isFinite(mtime) ? mtime : o.uploaded.getTime() / 1000 });
    }
    cursor = res.truncated ? res.cursor : undefined;
  } while (cursor);
  return { files };
}

export async function handleSync(request, bucket, index = null, now = () => new Date()) {
  const url = new URL(request.url);
  const vault = new Vault(bucket, now, index);
  try {
    if (url.pathname === "/sync/manifest") {
      if (request.method !== "GET") return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET" } });
      return json({ ...(await manifest(bucket)), server_time: now().toISOString() });
    }
    if (url.pathname !== "/sync/file") return new Response("Not found\n", { status: 404 });
    const path = syncPath(url);

    if (request.method === "GET") {
      const o = await bucket.get(path);
      if (!o) return json({ error: "NOT_FOUND" }, 404);
      return new Response(await o.arrayBuffer(), {
        headers: {
          "Content-Type": "application/octet-stream",
          ETag: `"${o.etag}"`,
          "X-Mtime": o.customMetadata?.mtime ?? String(o.uploaded.getTime() / 1000),
        },
      });
    }

    if (request.method === "PUT") {
      const ifMatch = unquote(request.headers.get("If-Match"));
      const create = request.headers.get("If-None-Match")?.trim() === "*";
      if (!ifMatch && !create) return json({ error: "PRECONDITION_REQUIRED: send If-Match or If-None-Match: *" }, 428);
      const body = await request.arrayBuffer();
      const current = await bucket.get(path);
      if (create ? current : current?.etag !== ifMatch) return precondition(current);
      const mtime = mtimeFrom(request, now);
      if (current) await vault.backup(current, await current.arrayBuffer(), "sync");
      const put = await bucket.put(path, body, {
        httpMetadata: { contentType: contentType(path) },
        customMetadata: { mtime, ctime: current?.customMetadata?.ctime ?? mtime },
        onlyIf: current ? { etagMatches: current.etag } : new Headers({ "If-None-Match": "*" }),
      });
      if (!put) return precondition(await bucket.head(path));
      const text = isTextFile(path) ? new TextDecoder().decode(body) : null;
      await vault.reindex((ix) => ix.upsert({ path, etag: put.etag, size: put.size, modified: put.uploaded.toISOString() }, text));
      return json({ path, etag: put.etag, size: put.size, mtime: Number(mtime) }, current ? 200 : 201, { ETag: `"${put.etag}"` });
    }

    if (request.method === "DELETE") {
      const ifMatch = unquote(request.headers.get("If-Match"));
      if (!ifMatch) return json({ error: "PRECONDITION_REQUIRED: send If-Match" }, 428);
      const current = await bucket.get(path);
      if (!current || current.etag !== ifMatch) return precondition(current);
      await vault.backup(current, await current.arrayBuffer(), "sync-delete");
      await bucket.delete(path);
      await vault.reindex((ix) => ix.remove(path));
      return json({ path, deleted: true });
    }

    return new Response("Method not allowed\n", { status: 405, headers: { Allow: "GET, PUT, DELETE" } });
  } catch (e) {
    if (e instanceof UserError) return json({ error: e.message }, 400);
    throw e;
  }
}

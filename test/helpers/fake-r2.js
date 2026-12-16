// In-memory stand-in for the parts of an R2Bucket binding the vault uses:
// get, head, put (with onlyIf.etagMatches), delete and list (prefix,
// delimiter, cursor, limit). Objects behave like R2's: etag changes on every
// put, uploaded is the put time. onlyIf also takes Headers with If-None-Match: *.
import { createHash } from "node:crypto";

const toBytes = (body) =>
  typeof body === "string" ? new TextEncoder().encode(body) : new Uint8Array(body instanceof ArrayBuffer ? body : body.buffer ?? body);

export class FakeR2 {
  constructor() {
    this.objects = new Map();
    this.seq = 0;
    this.ops = 0;
    this.contentEtags = false; // true: etag = MD5 of the bytes, as real R2 gives single-part uploads
  }

  meta(key) {
    const o = this.objects.get(key);
    return o && {
      key,
      size: o.bytes.length,
      etag: o.etag,
      uploaded: o.uploaded,
      httpMetadata: { ...o.httpMetadata },
      customMetadata: { ...o.customMetadata },
    };
  }

  async head(key) {
    this.ops++;
    return this.meta(key) ?? null;
  }

  async get(key) {
    this.ops++;
    const m = this.meta(key);
    if (!m) return null;
    const bytes = this.objects.get(key).bytes.slice();
    let used = false;
    const once = () => {
      if (used) throw new TypeError("body already used");
      used = true;
    };
    return {
      ...m,
      text: async () => (once(), new TextDecoder().decode(bytes)),
      arrayBuffer: async () => (once(), bytes.buffer),
    };
  }

  async put(key, body, opts = {}) {
    this.ops++;
    const cur = this.objects.get(key);
    const only = opts.onlyIf;
    if (only instanceof Headers) {
      if (only.get("If-None-Match") === "*" && cur) return null;
    } else if (only?.etagMatches && cur?.etag !== only.etagMatches) return null;
    const bytes = toBytes(body);
    this.seq++;
    this.objects.set(key, {
      bytes,
      etag: this.contentEtags
        ? createHash("md5").update(bytes).digest("hex")
        : createHash("md5").update(bytes).update(String(this.seq)).digest("hex"),
      uploaded: new Date(Date.now() + this.seq),
      httpMetadata: opts.httpMetadata ?? {},
      customMetadata: opts.customMetadata ?? {},
    });
    return this.meta(key);
  }

  async delete(key) {
    this.ops++;
    this.objects.delete(key);
  }

  async list({ prefix = "", delimiter, cursor, limit = 1000 } = {}) {
    this.ops++;
    const keys = [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
    const objects = [];
    const prefixes = new Set();
    for (const k of keys) {
      const rest = k.slice(prefix.length);
      const at = delimiter ? rest.indexOf(delimiter) : -1;
      if (at >= 0) prefixes.add(prefix + rest.slice(0, at + 1));
      else objects.push(this.meta(k));
    }
    const start = cursor ? Number(cursor) : 0;
    const page = objects.slice(start, start + limit);
    const truncated = start + limit < objects.length;
    return { objects: page, delimitedPrefixes: [...prefixes], truncated, cursor: truncated ? String(start + limit) : undefined };
  }

  /** A device sync: write a file the way Remotely Save does. */
  device(key, text) {
    return this.put(key, text, { customMetadata: { mtime: String(Date.now() / 1000) } });
  }
}

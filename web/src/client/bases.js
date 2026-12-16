// Read view of an Obsidian Base (.base): the YAML's filters, formulas,
// property names and views, evaluated over every file in the vault, shown as
// a table, cards or a list. Editing stays in the text editor (Edit view).
//
// What is covered (Obsidian's Bases syntax, https://obsidian.md/help/bases/syntax):
// - filters (global and per view): a statement, or and / or / not lists, nested
// - expressions: literals, note / file / formula / this properties, [ ] lists,
//   ! - * / % + - == != > < >= <= && ||, date arithmetic with "1 week"-style durations
// - file.name, basename, path, folder, ext, size, mtime, ctime (= mtime here),
//   tags, links, embeds, properties; hasTag, inFolder, hasLink, hasProperty
// - functions: if, date, now, today, link, list, number, min, max, file
// - methods on text, numbers, lists and dates (contains, startsWith, lower,
//   toFixed, round, join, format, …)
// - formulas (they may use each other), properties.displayName
// - views: table, cards (with `image`), list; any other type (kanban, map,
//   a plugin's) is shown as a table. order, sort, groupBy, limit, summaries.
import { parse as parseYaml } from "yaml";

// ---------------------------------------------------------------- values

const isDate = (v) => v instanceof Date;
const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const toDate = (v) => {
  if (isDate(v)) return v;
  if (typeof v === "number") return new Date(v);
  if (typeof v === "string" && DATE_RE.test(v.trim())) {
    const s = v.trim();
    const d = new Date(s.length === 10 ? `${s}T00:00:00` : s.replace(" ", "T"));
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
};

class Link {
  constructor(target, display = null) {
    this.target = target;
    this.display = display;
  }
  toString() {
    return this.display ?? this.target;
  }
}

/** "[[Target|alias]]" -> Link; anything else unchanged. */
const asLink = (v) => {
  if (v instanceof Link) return v;
  if (typeof v === "string") {
    const m = /^\s*!?\[\[([^\]|#]*)(?:#[^\]|]*)?(?:\|([^\]]*))?\]\]\s*$/.exec(v);
    if (m) return new Link(m[1].trim(), m[2] ?? null);
  }
  return v;
};

/** Turns parsed YAML into Bases values: date strings become dates, "[[x]]" becomes a link. */
function fromYaml(v) {
  if (Array.isArray(v)) return v.map(fromYaml);
  if (typeof v === "string") return toDate(v) ?? asLink(v);
  if (v && typeof v === "object" && !isDate(v)) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fromYaml(x)]));
  return v;
}

const isEmpty = (v) => v == null || v === "" || (Array.isArray(v) && v.length === 0) || (typeof v === "object" && !isDate(v) && !(v instanceof Link) && !(v instanceof FileRef) && Object.keys(v).length === 0);

function str(v) {
  if (v == null) return "";
  if (isDate(v)) return formatDate(v, v.getHours() || v.getMinutes() ? "YYYY-MM-DD HH:mm" : "YYYY-MM-DD");
  if (Array.isArray(v)) return v.map(str).join(", ");
  if (v instanceof FileRef) return v.path;
  return String(v);
}

const pad = (n, w = 2) => String(n).padStart(w, "0");
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Moment-style format tokens: YYYY YY MMMM MMM MM M DD D dddd ddd HH H hh h mm ss A a. */
export function formatDate(d, fmt = "YYYY-MM-DD") {
  const map = {
    YYYY: d.getFullYear(), YY: pad(d.getFullYear() % 100), MMMM: MONTHS[d.getMonth()], MMM: MONTHS[d.getMonth()].slice(0, 3),
    MM: pad(d.getMonth() + 1), M: d.getMonth() + 1, DD: pad(d.getDate()), D: d.getDate(), dddd: DAYS[d.getDay()],
    ddd: DAYS[d.getDay()].slice(0, 3), HH: pad(d.getHours()), H: d.getHours(), hh: pad(d.getHours() % 12 || 12),
    h: d.getHours() % 12 || 12, mm: pad(d.getMinutes()), ss: pad(d.getSeconds()), A: d.getHours() < 12 ? "AM" : "PM", a: d.getHours() < 12 ? "am" : "pm",
  };
  return String(fmt).replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|ss|A|a/g, (t, lit) => lit ?? String(map[t]));
}

const UNITS = { y: 365 * 864e5, year: 365 * 864e5, M: 30 * 864e5, month: 30 * 864e5, w: 7 * 864e5, week: 7 * 864e5, d: 864e5, day: 864e5, h: 36e5, hour: 36e5, m: 6e4, minute: 6e4, s: 1e3, second: 1e3 };

/** "1 week", "2d", "-3h", "1M 4h" -> { ms, months, years }; null if it isn't a duration. */
function parseDuration(s) {
  if (typeof s !== "string") return null;
  const parts = [...s.trim().matchAll(/([+-]?\d+(?:\.\d+)?)\s*([a-zA-Z]+)/g)];
  if (!parts.length || parts.map((p) => p[0]).join("").replace(/\s/g, "") !== s.replace(/\s/g, "")) return null;
  const out = { ms: 0, months: 0 };
  for (const [, n, unit] of parts) {
    const u = unit === "M" ? "M" : unit.toLowerCase().replace(/s$/, "");
    const key = u === "M" || u === "month" || u === "mo" ? "month" : u === "y" || u === "yr" || u === "year" ? "year" : u;
    if (key === "month") out.months += Number(n);
    else if (key === "year") out.months += 12 * Number(n);
    else if (UNITS[key]) out.ms += Number(n) * UNITS[key];
    else return null;
  }
  return out;
}

function addDuration(d, dur, sign) {
  const r = new Date(d.getTime());
  if (dur.months) r.setMonth(r.getMonth() + sign * dur.months);
  return new Date(r.getTime() + sign * dur.ms);
}

// ---------------------------------------------------------------- files

/** A vault file as Bases sees it. */
export class FileRef {
  constructor(row, ctx) {
    this.row = row;
    this.ctx = ctx;
    this.path = row.path;
  }
  get name() { return this.path.split("/").pop(); }
  get basename() { return this.name.replace(/\.[^.]+$/, ""); }
  get folder() { return this.path.includes("/") ? this.path.slice(0, this.path.lastIndexOf("/")) : ""; }
  get ext() { return /\.([^./]+)$/.exec(this.path)?.[1] ?? ""; }
  get size() { return this.row.size ?? null; }
  get mtime() { return this.row.mtime ? new Date(this.row.mtime) : null; }
  get ctime() { return this.mtime; }
  get properties() { return this.row.props ?? {}; }
  get tags() { return this.row.tags ?? []; }
  get links() { return (this.row.links ?? []).map((t) => new Link(t)); }
  get embeds() { return (this.row.embeds ?? []).map((t) => new Link(t)); }
  get file() { return this; }
  toString() { return this.path; }
}

const FILE_FIELDS = new Set(["name", "basename", "path", "folder", "ext", "size", "mtime", "ctime", "properties", "tags", "links", "embeds", "file"]);

/** Where a link, file or name points, as a vault path (or the text, if it resolves to nothing). */
function targetOf(v, ctx) {
  if (v instanceof FileRef) return v.path;
  const l = asLink(v);
  const t = l instanceof Link ? l.target : str(v);
  return ctx.resolve(t) ?? t;
}

// ---------------------------------------------------------------- parser

const TOKEN = /\s*(?:(\d+(?:\.\d+)?)|("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*')|([A-Za-z_$\p{L}][\w$\p{L}\p{N}]*)|(==|!=|>=|<=|&&|\|\||[()[\],.!+\-*/%<>]))/uy;

function tokenize(src) {
  const out = [];
  TOKEN.lastIndex = 0;
  let i = 0;
  while (i < src.length) {
    if (/^\s*$/.test(src.slice(i))) break;
    TOKEN.lastIndex = i;
    const m = TOKEN.exec(src);
    if (!m) throw new Error(`can't read "${src.slice(i, i + 12)}"`);
    i = TOKEN.lastIndex;
    if (m[1] != null) out.push({ t: "num", v: Number(m[1]) });
    else if (m[2] != null) out.push({ t: "str", v: m[2].slice(1, -1).replace(/\\(.)/g, "$1") });
    else if (m[3] != null) out.push({ t: "id", v: m[3] });
    else out.push({ t: "op", v: m[4] });
  }
  return out;
}

const cache = new Map();

/** Parses one expression into a tree. Throws on bad syntax. */
export function parseExpr(src) {
  if (cache.has(src)) return cache.get(src);
  const toks = tokenize(String(src));
  let p = 0;
  const peek = (v) => toks[p]?.t === "op" && toks[p].v === v;
  const take = (v) => {
    if (!peek(v)) throw new Error(`expected "${v}"`);
    p++;
  };
  const args = () => {
    take("(");
    const list = [];
    if (!peek(")")) do list.push(or()); while (peek(",") && ++p);
    take(")");
    return list;
  };
  const primary = () => {
    const tk = toks[p++];
    if (!tk) throw new Error("unexpected end");
    if (tk.t === "num" || tk.t === "str") return { k: "lit", v: tk.v };
    if (tk.t === "id") {
      if (tk.v === "true" || tk.v === "false") return { k: "lit", v: tk.v === "true" };
      if (tk.v === "null") return { k: "lit", v: null };
      return { k: "id", name: tk.v };
    }
    if (tk.v === "(") {
      const e = or();
      take(")");
      return e;
    }
    if (tk.v === "[") {
      const items = [];
      if (!peek("]")) do items.push(or()); while (peek(",") && ++p);
      take("]");
      return { k: "list", items };
    }
    throw new Error(`unexpected "${tk.v}"`);
  };
  const postfix = () => {
    let e = primary();
    for (;;) {
      if (peek(".")) {
        p++;
        const tk = toks[p++];
        if (tk?.t !== "id") throw new Error("expected a name after '.'");
        e = { k: "mem", obj: e, name: tk.v };
      } else if (peek("[")) {
        p++;
        const i = or();
        take("]");
        e = { k: "idx", obj: e, i };
      } else if (peek("(")) e = { k: "call", fn: e, args: args() };
      else return e;
    }
  };
  const unary = () => (peek("!") ? (p++, { k: "not", x: unary() }) : peek("-") ? (p++, { k: "neg", x: unary() }) : postfix());
  const level = (next, ops) => () => {
    let e = next();
    while (toks[p]?.t === "op" && ops.includes(toks[p].v)) {
      const op = toks[p++].v;
      e = { k: "bin", op, a: e, b: next() };
    }
    return e;
  };
  const mul = level(unary, ["*", "/", "%"]);
  const add = level(mul, ["+", "-"]);
  const cmp = level(add, ["==", "!=", ">", "<", ">=", "<="]);
  const and = level(cmp, ["&&"]);
  const or = level(and, ["||"]);
  const tree = or();
  if (p < toks.length) throw new Error(`unexpected "${toks[p].v}"`);
  cache.set(src, tree);
  return tree;
}

// ---------------------------------------------------------------- evaluation

const truthy = (v) => !isEmpty(v) && v !== false && v !== 0;

function loose(a, b, ctx) {
  a = asLink(a);
  b = asLink(b);
  if (a instanceof Link || b instanceof Link || a instanceof FileRef || b instanceof FileRef) return targetOf(a, ctx) === targetOf(b, ctx);
  if (isDate(a) || isDate(b)) {
    const x = toDate(a);
    const y = toDate(b);
    return !!x && !!y && x.getTime() === y.getTime();
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => loose(x, b[i], ctx));
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "") return a === Number(b);
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "") return b === Number(a);
  return a === b || (a == null && b == null);
}

function order(a, b) {
  if (a == null || b == null) return a == null && b == null ? 0 : a == null ? -1 : 1;
  if (isDate(a) || isDate(b)) return (toDate(a)?.getTime() ?? NaN) - (toDate(b)?.getTime() ?? NaN);
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "boolean" && typeof b === "boolean") return Number(a) - Number(b);
  const na = Number(a), nb = Number(b);
  if (typeof a !== "object" && typeof b !== "object" && str(a).trim() && str(b).trim() && !Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
  return str(a).localeCompare(str(b), undefined, { numeric: true, sensitivity: "base" });
}

function binary(op, a, b, ctx) {
  switch (op) {
    case "==": return loose(a, b, ctx);
    case "!=": return !loose(a, b, ctx);
    case ">": case "<": case ">=": case "<=": {
      if (a == null || b == null) return false;
      const c = order(a, b);
      if (Number.isNaN(c)) return false;
      return op === ">" ? c > 0 : op === "<" ? c < 0 : op === ">=" ? c >= 0 : c <= 0;
    }
    case "+": case "-": {
      const sign = op === "+" ? 1 : -1;
      if (isDate(a)) {
        if (isDate(b) && sign < 0) return a.getTime() - b.getTime();
        const dur = typeof b === "number" ? { ms: b, months: 0 } : parseDuration(b);
        if (dur) return addDuration(a, dur, sign);
      }
      if (op === "+" && (typeof a === "string" || typeof b === "string" || a instanceof Link || b instanceof Link)) return str(a) + str(b);
      if (op === "+" && Array.isArray(a)) return a.concat(b);
      return op === "+" ? Number(a) + Number(b) : Number(a) - Number(b);
    }
    case "*": return Number(a) * Number(b);
    case "/": return Number(b) === 0 ? null : Number(a) / Number(b);
    case "%": return Number(a) % Number(b);
  }
  throw new Error(`unknown operator ${op}`);
}

const roundTo = (n, d = 0) => {
  const f = 10 ** d;
  return Math.round(Number(n) * f) / f;
};

const tagMatch = (tags, want) => {
  const w = str(want).replace(/^#/, "").toLowerCase();
  return tags.some((t) => {
    const x = t.toLowerCase();
    return x === w || x.startsWith(`${w}/`);
  });
};

function method(obj, name, args, ctx) {
  // Files
  if (obj instanceof FileRef) {
    switch (name) {
      case "hasTag": return args.some((t) => tagMatch(obj.tags, t));
      case "inFolder": {
        const f = str(args[0]).replace(/^\/+|\/+$/g, "");
        return !f || obj.folder === f || obj.folder.startsWith(`${f}/`);
      }
      case "hasLink": {
        const want = targetOf(args[0], ctx);
        return [...obj.links, ...obj.embeds].some((l) => targetOf(l, ctx) === want);
      }
      case "hasProperty": return Object.hasOwn(obj.properties, str(args[0]));
      case "asLink": return new Link(obj.path, args[0] != null ? str(args[0]) : null);
    }
  }
  // Anything
  switch (name) {
    case "isEmpty": return isEmpty(obj);
    case "toString": return str(obj);
    case "isTruthy": return truthy(obj);
  }
  if (obj == null) return null; // a missing property: no value, not an error
  if (obj instanceof Link) {
    if (name === "asFile") return ctx.fileAt(targetOf(obj, ctx));
    if (name === "linksTo") return targetOf(obj, ctx) === targetOf(args[0], ctx);
    obj = obj.toString();
  }
  if (Array.isArray(obj)) {
    switch (name) {
      case "contains": return obj.some((x) => loose(x, args[0], ctx));
      case "containsAny": return args.some((a) => obj.some((x) => loose(x, a, ctx)));
      case "containsAll": return args.every((a) => obj.some((x) => loose(x, a, ctx)));
      case "join": return obj.map(str).join(args[0] != null ? str(args[0]) : ", ");
      case "unique": return obj.filter((x, i) => obj.findIndex((y) => loose(x, y, ctx)) === i);
      case "sort": return [...obj].sort(order);
      case "reverse": return [...obj].reverse();
      case "flat": return obj.flat(Infinity);
      case "slice": return obj.slice(args[0] ?? 0, args[1]);
      case "sum": return summarize("sum", obj);
      case "mean": case "average": {
        const nums = obj.map(Number).filter((n) => !Number.isNaN(n));
        return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : null;
      }
      case "min": case "max": case "median": return summarize(name, obj);
    }
  }
  if (isDate(obj)) {
    switch (name) {
      case "format": return formatDate(obj, args[0] != null ? str(args[0]) : "YYYY-MM-DD");
      case "date": return new Date(obj.getFullYear(), obj.getMonth(), obj.getDate());
      case "time": return formatDate(obj, "HH:mm:ss");
      case "relative": {
        const days = Math.round((obj.getTime() - Date.now()) / 864e5);
        return days === 0 ? "today" : days > 0 ? `in ${days} day${days === 1 ? "" : "s"}` : `${-days} day${days === -1 ? "" : "s"} ago`;
      }
    }
  }
  if (typeof obj === "number") {
    switch (name) {
      case "toFixed": return obj.toFixed(Number(args[0] ?? 0));
      case "round": return roundTo(obj, Number(args[0] ?? 0));
      case "floor": return Math.floor(obj);
      case "ceil": return Math.ceil(obj);
      case "abs": return Math.abs(obj);
    }
  }
  if (typeof obj === "string") {
    const a = args.map(str);
    switch (name) {
      case "contains": return obj.includes(a[0]);
      case "containsAny": return a.some((x) => obj.includes(x));
      case "containsAll": return a.every((x) => obj.includes(x));
      case "startsWith": return obj.startsWith(a[0]);
      case "endsWith": return obj.endsWith(a[0]);
      case "lower": return obj.toLowerCase();
      case "upper": return obj.toUpperCase();
      case "title": return obj.replace(/\b\p{L}/gu, (c) => c.toUpperCase());
      case "trim": return obj.trim();
      case "replace": return obj.split(a[0]).join(a[1] ?? "");
      case "split": return obj.split(a[0] ?? ",");
      case "slice": return obj.slice(args[0] ?? 0, args[1]);
      case "repeat": return obj.repeat(Number(args[0] ?? 0));
    }
  }
  throw new Error(`${name}() isn't supported here`);
}

function member(obj, name, ctx) {
  if (obj == null) return null;
  if (obj instanceof FileRef) return FILE_FIELDS.has(name) ? obj[name] : null;
  if (name === "length" && (typeof obj === "string" || Array.isArray(obj))) return obj.length;
  if (isDate(obj)) {
    const parts = { year: obj.getFullYear(), month: obj.getMonth() + 1, day: obj.getDate(), hour: obj.getHours(), minute: obj.getMinutes(), second: obj.getSeconds() };
    if (name in parts) return parts[name];
  }
  if (obj instanceof Link) return name === "target" ? obj.target : name === "display" ? obj.display : null;
  if (typeof obj === "object" && !Array.isArray(obj)) return Object.hasOwn(obj, name) ? obj[name] : null;
  return null;
}

const GLOBALS = {
  date: (args) => toDate(args[0]) ?? (args[0] != null ? (() => { const d = new Date(str(args[0])); return Number.isNaN(d.getTime()) ? null : d; })() : null),
  now: () => new Date(),
  today: () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), d.getDate()); },
  link: (args) => new Link(args[0] instanceof FileRef ? args[0].path : str(args[0]), args[1] != null ? str(args[1]) : null),
  list: (args) => (Array.isArray(args[0]) ? args[0] : args[0] == null ? [] : [args[0]]),
  number: (args) => { const n = isDate(args[0]) ? args[0].getTime() : typeof args[0] === "boolean" ? Number(args[0]) : Number(args[0]); return Number.isNaN(n) ? null : n; },
  min: (args) => Math.min(...args.flat().map(Number)),
  max: (args) => Math.max(...args.flat().map(Number)),
};

/** Evaluates a tree for one file row. */
function evaluate(e, row, ctx) {
  switch (e.k) {
    case "lit": return e.v;
    case "list": return e.items.map((x) => evaluate(x, row, ctx));
    case "id":
      if (e.name === "file") return row.file;
      if (e.name === "note") return row.file.properties;
      if (e.name === "formula") return row.formulas;
      if (e.name === "this") return ctx.self;
      if (e.name === "values" && row.values !== undefined) return row.values; // in a custom summary
      return row.file.properties[e.name] ?? null;
    case "mem":
      if (e.obj.k === "id" && e.obj.name === "formula") return row.formulas[e.name] ?? null;
      return member(evaluate(e.obj, row, ctx), e.name, ctx);
    case "idx": {
      const o = evaluate(e.obj, row, ctx);
      const i = evaluate(e.i, row, ctx);
      return Array.isArray(o) ? o[i < 0 ? o.length + i : i] ?? null : member(o, str(i), ctx);
    }
    case "not": return !truthy(evaluate(e.x, row, ctx));
    case "neg": return -Number(evaluate(e.x, row, ctx));
    case "bin":
      if (e.op === "&&") return truthy(evaluate(e.a, row, ctx)) && truthy(evaluate(e.b, row, ctx));
      if (e.op === "||") { const a = evaluate(e.a, row, ctx); return truthy(a) ? a : evaluate(e.b, row, ctx); }
      return binary(e.op, evaluate(e.a, row, ctx), evaluate(e.b, row, ctx), ctx);
    case "call": {
      if (e.fn.k === "id" && e.fn.name === "if") {
        // Only the branch taken is evaluated, so if(price, rating / price) is safe without a price.
        const [c, a, b] = e.args;
        return truthy(c && evaluate(c, row, ctx)) ? (a ? evaluate(a, row, ctx) : null) : b ? evaluate(b, row, ctx) : null;
      }
      const args = e.args.map((a) => evaluate(a, row, ctx));
      if (e.fn.k === "id") {
        if (e.fn.name === "file") return ctx.fileAt(targetOf(args[0], ctx));
        const g = GLOBALS[e.fn.name];
        if (!g) throw new Error(`${e.fn.name}() isn't supported here`);
        return g(args);
      }
      if (e.fn.k === "mem") return method(evaluate(e.fn.obj, row, ctx), e.fn.name, args, ctx);
      throw new Error("that can't be called");
    }
  }
  return null;
}

// ---------------------------------------------------------------- the base

/** Front matter tags: a list or "a, b" / "a b"; with or without '#'. */
function tagList(v) {
  const list = Array.isArray(v) ? v : typeof v === "string" ? v.split(/[,\s]+/) : [];
  return list.map((t) => str(t).replace(/^#/, "").trim()).filter(Boolean);
}

/**
 * Rows for every vault file: `files` from the manifest [{ path, size, mtime (seconds) }],
 * `meta` from /api/notes-meta [{ path, frontMatter, tags, links, embeds }].
 */
export function buildRows(files, meta) {
  const byPath = new Map(meta.map((m) => [m.path, m]));
  return files.map((f) => {
    const m = byPath.get(f.path);
    let props = {};
    if (m?.frontMatter) {
      try {
        const y = parseYaml(m.frontMatter);
        if (y && typeof y === "object" && !Array.isArray(y)) props = fromYaml(y);
      } catch {}
    }
    const tags = [...new Set([...tagList(props.tags ?? props.tag), ...(m?.tags ?? [])])];
    // The manifest's mtime is in seconds (as Remotely Save and the plugin write it).
    const mtime = Number.isFinite(f.mtime) ? f.mtime * 1000 : m?.modified ? Date.parse(m.modified) : null;
    return { path: f.path, size: f.size, mtime, props, tags, links: m?.links ?? [], embeds: m?.embeds ?? [] };
  });
}

function filterTree(f) {
  if (f == null) return null;
  if (typeof f === "string" || typeof f === "boolean" || typeof f === "number") return { k: "expr", tree: parseExpr(String(f)) };
  if (Array.isArray(f)) return { k: "and", list: f.map(filterTree) };
  if (typeof f === "object") {
    const key = ["and", "or", "not"].find((k) => k in f);
    if (!key) throw new Error(`a filter needs and, or or not (got ${Object.keys(f).join(", ")})`);
    const list = Array.isArray(f[key]) ? f[key] : [f[key]];
    return { k: key, list: list.map(filterTree) };
  }
  throw new Error("unreadable filter");
}

function passes(t, row, ctx) {
  if (!t) return true;
  switch (t.k) {
    case "expr": return truthy(evaluate(t.tree, row, ctx));
    case "and": return t.list.every((x) => passes(x, row, ctx));
    case "or": return t.list.some((x) => passes(x, row, ctx));
    case "not": return !t.list.some((x) => passes(x, row, ctx));
  }
  return true;
}

/** A column's value: "file.name", "note.x" or "x", "formula.y". */
function propValue(id, row, ctx) {
  const dot = id.indexOf(".");
  const head = dot < 0 ? null : id.slice(0, dot);
  const rest = id.slice(dot + 1);
  if (head === "file") return member(row.file, rest, ctx);
  if (head === "formula") return row.formulas[rest] ?? null;
  if (head === "note") return row.file.properties[rest] ?? null;
  return row.file.properties[id] ?? null;
}

export function displayName(id, config) {
  const name = config.properties?.[id]?.displayName ?? config.properties?.[id.replace(/^note\./, "")]?.displayName;
  if (name) return String(name);
  if (id === "file.name") return "file name";
  return id.replace(/^(note|formula)\./, "").replace(/^file\./, "file ");
}

function summarize(kind, values) {
  const present = values.filter((v) => !isEmpty(v));
  const nums = present.map(Number).filter((n) => !Number.isNaN(n));
  const dates = present.map(toDate).filter(Boolean);
  const sorted = [...nums].sort((a, b) => a - b);
  switch (String(kind).toLowerCase()) {
    case "sum": return nums.reduce((a, b) => a + b, 0);
    case "average": return nums.length ? roundTo(nums.reduce((a, b) => a + b, 0) / nums.length, 2) : null;
    case "min": return nums.length ? sorted[0] : null;
    case "max": return nums.length ? sorted[sorted.length - 1] : null;
    case "range": return nums.length ? sorted[sorted.length - 1] - sorted[0] : null;
    case "median": return nums.length ? (sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2) : null;
    case "stddev": {
      if (!nums.length) return null;
      const m = nums.reduce((a, b) => a + b, 0) / nums.length;
      return roundTo(Math.sqrt(nums.reduce((a, b) => a + (b - m) ** 2, 0) / nums.length), 2);
    }
    case "earliest": return dates.length ? new Date(Math.min(...dates.map((d) => d.getTime()))) : null;
    case "latest": return dates.length ? new Date(Math.max(...dates.map((d) => d.getTime()))) : null;
    case "checked": return values.filter((v) => v === true).length;
    case "unchecked": return values.filter((v) => v === false).length;
    case "empty": return values.length - present.length;
    case "filled": return present.length;
    case "unique": return new Set(present.map(str)).size;
  }
  return null;
}

/**
 * Evaluates a .base file. Returns { views: [{ name, type, columns, groups:
 * [{ key, rows }], total, summaries, image }], errors } where each row is
 * { file, values: { [column]: value } }.
 */
export function evaluateBase(text, rows, { basePath, resolve }) {
  const errors = [];
  let config;
  try {
    config = parseYaml(text || "") ?? {};
  } catch (e) {
    return { views: [], errors: [`The YAML can't be read: ${e.message}`] };
  }
  if (typeof config !== "object" || Array.isArray(config)) return { views: [], errors: ["A base must be a YAML map (filters, formulas, properties, views)."] };

  const files = new Map();
  const ctx = { resolve, fileAt: (p) => files.get(p) ?? null, self: null };
  for (const r of rows) files.set(r.path, new FileRef(r, ctx));
  ctx.self = files.get(basePath) ?? new FileRef({ path: basePath }, ctx);

  const formulas = {};
  for (const [name, src] of Object.entries(config.formulas ?? {})) {
    try {
      formulas[name] = parseExpr(String(src));
    } catch (e) {
      errors.push(`Formula ${name}: ${e.message}`);
    }
  }
  const formulaErrors = new Set();
  const makeRow = (file) => {
    const row = { file, formulas: null };
    const cacheF = new Map();
    const busy = new Set();
    row.formulas = new Proxy({}, {
      get(_, name) {
        if (typeof name !== "string" || !formulas[name]) return null;
        if (cacheF.has(name)) return cacheF.get(name);
        if (busy.has(name)) return null; // a circular formula
        busy.add(name);
        let v = null;
        try {
          v = evaluate(formulas[name], row, ctx);
        } catch (e) {
          if (!formulaErrors.has(name)) errors.push(`Formula ${name}: ${e.message}`);
          formulaErrors.add(name);
        }
        busy.delete(name);
        cacheF.set(name, v);
        return v;
      },
      has: (_, name) => !!formulas[name],
    });
    return row;
  };

  const all = [...files.values()].map(makeRow);
  let global = null;
  try {
    global = filterTree(config.filters);
  } catch (e) {
    errors.push(`Filters: ${e.message}`);
  }
  const safePasses = (t, row, label) => {
    try {
      return passes(t, row, ctx);
    } catch (e) {
      if (!errors.includes(`${label}: ${e.message}`)) errors.push(`${label}: ${e.message}`);
      return false;
    }
  };
  const base = all.filter((r) => safePasses(global, r, "Filters"));

  const viewList = Array.isArray(config.views) && config.views.length ? config.views : [{ type: "table", name: "Table" }];
  const views = viewList.map((v, i) => {
    const name = String(v?.name ?? `View ${i + 1}`);
    let vf = null;
    try {
      vf = filterTree(v?.filters);
    } catch (e) {
      errors.push(`${name} filters: ${e.message}`);
    }
    let list = base.filter((r) => safePasses(vf, r, `${name} filters`));
    const columns = Array.isArray(v?.order) && v.order.length ? v.order.map(String) : ["file.name"];
    const sorts = (Array.isArray(v?.sort) ? v.sort : []).filter((s) => s?.property).map((s) => ({ id: String(s.property), dir: /^desc/i.test(s.direction) ? -1 : 1 }));
    const val = (id, r) => {
      try {
        return propValue(id, r, ctx);
      } catch {
        return null;
      }
    };
    if (sorts.length) list = [...list].sort((a, b) => { for (const s of sorts) { const c = order(val(s.id, a), val(s.id, b)); if (c) return s.dir * c; } return 0; });
    const total = list.length;
    const limit = Number(v?.limit);
    if (limit > 0) list = list.slice(0, limit);
    const toRow = (r) => ({ file: r.file, values: Object.fromEntries(columns.map((c) => [c, val(c, r)])), image: v?.image ? val(String(v.image), r) : null });
    let groups;
    const gb = typeof v?.groupBy === "string" ? { property: v.groupBy } : v?.groupBy;
    if (gb?.property) {
      const id = String(gb.property);
      const byKey = new Map();
      for (const r of list) {
        const key = val(id, r);
        const k = str(key);
        if (!byKey.has(k)) byKey.set(k, { key, rows: [] });
        byKey.get(k).rows.push(toRow(r));
      }
      groups = [...byKey.values()];
      if (Array.isArray(v.groupOrder)) {
        const want = v.groupOrder.map((x) => (x == null ? "" : str(fromYaml(x))));
        groups = want.map((k) => byKey.get(k)).filter(Boolean);
      } else {
        const dir = /^desc/i.test(gb.direction) ? -1 : 1;
        groups.sort((a, b) => dir * order(a.key, b.key));
      }
    } else groups = [{ key: undefined, rows: list.map(toRow) }];
    const summaries = {};
    for (const [id, kind] of Object.entries(v?.summaries ?? {})) {
      const custom = config.summaries?.[kind];
      if (custom) {
        try {
          const values = list.map((r) => val(id, r));
          summaries[id] = { label: String(kind), value: evaluate(parseExpr(String(custom)), { file: ctx.self, formulas: {} , values }, { ...ctx, self: ctx.self }) };
        } catch (e) {
          errors.push(`Summary ${kind}: ${e.message}`);
        }
      } else summaries[id] = { label: String(kind), value: summarize(kind, list.map((r) => val(id, r))) };
    }
    return { name, type: String(v?.type ?? "table"), columns, groups, total, shown: list.length, summaries, image: v?.image ?? null };
  });
  return { views, errors, config };
}

// ---------------------------------------------------------------- rendering

/**
 * HTML for one view. ctx: { escapeHtml, resolve, linkHref, fileUrl }.
 */
export function renderBaseView(result, index, ctx) {
  const esc = ctx.escapeHtml;
  const { views, errors, config } = result;
  const view = views[index] ?? views[0];
  const fileLink = (path, label = null) => {
    const shown = label ?? path.split("/").pop().replace(/\.md$/i, "");
    return `<a class="internal" href="${esc(ctx.linkHref(path, null))}" data-path="${esc(path)}">${esc(shown)}</a>`;
  };
  const cell = (v) => {
    if (v == null || v === "") return "";
    if (typeof v === "boolean") return `<input type="checkbox" disabled${v ? " checked" : ""}>`;
    if (v instanceof FileRef) return fileLink(v.path);
    if (v instanceof Link) {
      if (/^https?:/i.test(v.target)) return `<a href="${esc(v.target)}" target="_blank" rel="noopener noreferrer">${esc(v.display ?? v.target)}</a>`;
      const p = ctx.resolve(v.target);
      return p ? fileLink(p, v.display ?? v.target) : `<span class="internal unresolved">${esc(v.display ?? v.target)}</span>`;
    }
    if (Array.isArray(v)) return v.map((x) => `<span class="pill">${cell(x)}</span>`).join(" ");
    if (typeof v === "number") return esc(Number.isInteger(v) ? v.toLocaleString() : String(roundTo(v, 4)));
    if (typeof v === "object" && !isDate(v)) return esc(JSON.stringify(v));
    if (typeof v === "string" && /^https?:\/\/\S+$/.test(v)) return `<a href="${esc(v)}" target="_blank" rel="noopener noreferrer">${esc(v)}</a>`;
    return esc(str(v));
  };
  const value = (id, r) => (id === "file.name" ? fileLink(r.file.path) : cell(r.values[id]));

  const tabs = views.length > 1
    ? `<div class="base-tabs">${views.map((v, i) => `<button type="button" data-base-view="${i}" aria-pressed="${v === view}">${esc(v.name)}</button>`).join("")}</div>`
    : `<div class="base-tabs"><strong>${esc(view?.name ?? "")}</strong></div>`;
  const errs = errors.length ? `<div class="base-errors">${errors.map((e) => `<div>⚠ ${esc(e)}</div>`).join("")}</div>` : "";
  if (!view) return errs;
  const type = view.type.toLowerCase();
  const note = !["table", "cards", "list"].includes(type) ? ` · “${esc(view.type)}” views are shown as a table here` : "";
  const count = `<div class="muted small base-count">${view.total} result${view.total === 1 ? "" : "s"}${view.shown < view.total ? `, first ${view.shown} shown` : ""}${note} · edit the YAML in Edit view</div>`;

  const groupHead = (g) => (g.key === undefined ? "" : `<h3 class="base-group">${g.key == null || g.key === "" ? '<span class="muted">(none)</span>' : cell(g.key)} <span class="muted small">${g.rows.length}</span></h3>`);
  let body;
  if (type === "cards") {
    const imageUrl = (v) => {
      if (v == null || v === "") return null;
      const l = asLink(v);
      if (l instanceof Link) {
        const p = ctx.resolve(l.target);
        return p ? ctx.fileUrl(p) : /^https?:/i.test(l.target) ? l.target : null;
      }
      const s = str(v);
      if (/^https?:\/\//i.test(s)) return s;
      const p = ctx.resolve(s);
      return p ? ctx.fileUrl(p) : null;
    };
    body = view.groups.map((g) => groupHead(g) + `<div class="base-cards">${g.rows.map((r) => {
      const img = view.image ? imageUrl(r.image) : null;
      const props = view.columns.filter((c) => c !== "file.name").map((c) => {
        const v = value(c, r);
        return v ? `<div class="base-card-prop"><span class="muted small">${esc(displayName(c, config))}</span><div>${v}</div></div>` : "";
      }).join("");
      return `<div class="base-card">${img ? `<img src="${esc(img)}" alt="">` : ""}<div class="base-card-title">${fileLink(r.file.path)}</div>${props}</div>`;
    }).join("")}</div>`).join("");
  } else if (type === "list") {
    body = view.groups.map((g) => groupHead(g) + `<ul class="base-list">${g.rows.map((r) => {
      const extra = view.columns.filter((c) => c !== "file.name").map((c) => value(c, r)).filter(Boolean).join(" · ");
      return `<li>${fileLink(r.file.path)}${extra ? ` <span class="muted">· ${extra}</span>` : ""}</li>`;
    }).join("")}</ul>`).join("");
  } else {
    const head = `<thead><tr>${view.columns.map((c) => `<th>${esc(displayName(c, config))}</th>`).join("")}</tr></thead>`;
    const sums = Object.keys(view.summaries).length
      ? `<tfoot><tr>${view.columns.map((c) => { const s = view.summaries[c]; return `<td>${s ? `<span class="muted small">${esc(s.label)}</span> ${cell(s.value)}` : ""}</td>`; }).join("")}</tr></tfoot>`
      : "";
    body = view.groups.map((g) => groupHead(g) + `<div class="base-table-wrap"><table class="base-table">${head}<tbody>${g.rows.map((r) => `<tr>${view.columns.map((c) => `<td>${value(c, r)}</td>`).join("")}</tr>`).join("")}</tbody>${g === view.groups[view.groups.length - 1] ? sums : ""}</table></div>`).join("");
  }
  return tabs + errs + count + body;
}

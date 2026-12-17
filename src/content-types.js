// Content types for vault files by extension, shared by every Worker: stored
// as each R2 object's Content-Type, and used by the web editor when it serves
// a raw file. Unknown extensions are binary.
const TYPES = {
  md: "text/markdown; charset=utf-8",
  txt: "text/plain; charset=utf-8",
  csv: "text/csv; charset=utf-8",
  css: "text/css; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  ts: "text/plain; charset=utf-8",
  yaml: "text/yaml; charset=utf-8",
  yml: "text/yaml; charset=utf-8",
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  json: "application/json; charset=utf-8",
  canvas: "application/json; charset=utf-8",
  base: "text/yaml; charset=utf-8",
  xml: "application/xml",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  bmp: "image/bmp",
  avif: "image/avif",
  heic: "image/heic",
  ico: "image/x-icon",
  pdf: "application/pdf",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  flac: "audio/flac",
  mp4: "video/mp4",
  webm: "video/webm",
  mov: "video/quicktime",
  zip: "application/zip",
};

export const extension = (path) => /\.([^./]+)$/.exec(path)?.[1]?.toLowerCase() ?? "";

/** The Content-Type to store a vault file with. */
export const contentType = (path) => TYPES[extension(path)] ?? "application/octet-stream";

// Files whose text the search index holds (search-index.js). Every other file
// is indexed by name only (the companion Worker, companions/, writes a
// companion note with its text instead).
export const TEXT_EXTENSIONS = /\.(md|txt|canvas)$/i;
export const isTextFile = (path) => TEXT_EXTENSIONS.test(path);

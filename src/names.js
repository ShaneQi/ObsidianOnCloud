// File names every device can create. Obsidian refuses \ / : in file names on
// every platform, and Windows also * ? " < > | and names ending in a dot or a
// space. macOS and iOS allow them on disk (a "/" typed in Finder is a ":"), so
// such a file syncs up from one device and then fails on all the others.

const BAD_CHAR = /[\\:*?"<>|]/;
const BAD_CHARS = new RegExp(BAD_CHAR.source, "g");

/** True if some device could not create a file at this vault path. */
export const isBadPath = (path) => path.split("/").some((p) => BAD_CHAR.test(p) || /[. ]$/.test(p));

/** The same path with each such character replaced by "-", and trailing dots and spaces trimmed. */
export const safePath = (path) =>
  path
    .split("/")
    .map((p) => p.replace(BAD_CHARS, "-").replace(/[. ]+$/, "") || "-")
    .join("/");

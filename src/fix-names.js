// Hourly name fix (sync Worker cron): a file whose name some devices can't
// create (":" from a Mac, for example; see names.js) is renamed to a safe name
// with "-" for each bad character, " 2", " 3"… if that is taken. New files get
// safe names when they are written; this catches files that reached the bucket
// another way (an older plugin, Remotely Save, a direct R2 upload).
//
// Renames go through Vault.move, so the old version is kept in .history/ and
// links to the file are updated. Other files are renamed before notes, so a
// companion's source link already points at the new name when the companion
// itself moves.
import { listVisible } from "./search-index.js";
import { Vault } from "./vault.js";
import { isBadPath, safePath } from "./names.js";
import { INDEX_LOG_PATH } from "./index-log.js";

const MAX_PER_RUN = 50;

function freeName(path, taken) {
  if (!taken.has(path)) return path;
  const dot = path.lastIndexOf(".");
  const [stem, ext] = dot > path.lastIndexOf("/") + 1 ? [path.slice(0, dot), path.slice(dot)] : [path, ""];
  let n = 2;
  while (taken.has(`${stem} ${n}${ext}`)) n++;
  return `${stem} ${n}${ext}`;
}

/** Renames up to MAX_PER_RUN badly named files. Returns { renamed: [{ from, to }], failed: [{ path, error }] }. */
export async function fixNames(bucket, index = null, now = () => new Date()) {
  const paths = (await listVisible(bucket)).map((o) => o.key).filter((p) => p !== INDEX_LOG_PATH);
  const bad = paths.filter(isBadPath);
  const out = { renamed: [], failed: [] };
  if (!bad.length) return out;
  const isNote = (p) => (/\.md$/i.test(p) ? 1 : 0);
  bad.sort((a, b) => isNote(a) - isNote(b) || (a < b ? -1 : a > b ? 1 : 0));
  const taken = new Set(paths);
  const vault = new Vault(bucket, now, index);
  for (const from of bad.slice(0, MAX_PER_RUN)) {
    const to = freeName(safePath(from), taken);
    try {
      await vault.move(from, to);
      taken.add(to);
      out.renamed.push({ from, to });
    } catch (e) {
      out.failed.push({ path: from, error: e?.message ?? String(e) });
    }
  }
  await index?.note(
    ...out.renamed.map((r) => `renamed ${r.from} to ${r.to} (some devices can't create that name)`),
    ...out.failed.map((f) => `could not rename ${f.path}: ${f.error}`),
  );
  return out;
}

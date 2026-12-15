// The page at GET /reindex: POSTs /reindex in a loop (one 200-file batch per
// request) and shows progress until nothing is pending. Runs in the signed-in
// person's browser, so no server-side loop has to outlive a request.
export const reindexPage = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Reindex vault search</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 36rem; margin: 3rem auto; padding: 0 1rem; color-scheme: light dark; }
  button { font: inherit; padding: .5rem 1rem; }
  progress { width: 100%; height: 1rem; }
  #log { font: 13px ui-monospace, monospace; white-space: pre-wrap; }
</style>
</head>
<body>
<h1>Reindex vault search</h1>
<p>Indexes every note that changed since the last run, 200 files per batch, until nothing is left.
Edits made through the plugin or Claude are already indexed; this catches up everything else.</p>
<p><button id="go">Reindex now</button></p>
<progress id="bar" hidden></progress>
<p id="status"></p>
<div id="log"></div>
<script>
const go = document.getElementById("go"), bar = document.getElementById("bar");
const status = document.getElementById("status"), log = document.getElementById("log");
go.onclick = async () => {
  go.disabled = true; bar.hidden = false; bar.removeAttribute("value"); log.textContent = "";
  let total = 0, start = null;
  try {
    for (let batch = 1; batch <= 1000; batch++) {
      const res = await fetch("/reindex", { method: "POST", credentials: "same-origin" });
      if (!res.ok) throw new Error(res.status + " " + (await res.text()).slice(0, 200));
      const s = await res.json();
      total += s.indexed;
      if (start === null) start = s.indexed + s.pending;
      if (start > 0) { bar.max = start; bar.value = Math.min(start, total); }
      log.textContent += "batch " + batch + ": " + s.indexed + " indexed, " + s.removed + " removed, " + s.pending + " left of " + s.files + " files\\n";
      status.textContent = s.done ? "Done: " + total + " files indexed." : "Working: " + s.pending + " files left…";
      if (s.done) break;
    }
  } catch (e) {
    status.textContent = "Stopped: " + e.message + ". Press the button to continue where it left off.";
  } finally {
    go.disabled = false;
  }
};
</script>
</body>
</html>
`;

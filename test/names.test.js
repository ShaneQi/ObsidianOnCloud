import { test } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";
import { hourly } from "../src/sync-worker.js";
import { ChangeLog } from "../src/change-log.js";
import { FakeR2 } from "./helpers/fake-r2.js";
import { FakeD1 } from "./helpers/fake-d1.js";
import { ACCESS_ENV, TOKEN } from "./helpers/access.js";

test("new files and move targets with names some devices refuse get a safe name", async () => {
  const r2 = new FakeR2();
  const e = { ...ACCESS_ENV, VAULT: r2, ALLOW_WRITES: "true" };
  const call = async (name, args) => {
    const res = await worker.fetch(
      new Request("https://vault.example/mcp", {
        method: "POST",
        headers: { "Content-Type": "application/json", "Cf-Access-Jwt-Assertion": TOKEN },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      }),
      e,
    );
    const r = (await res.json()).result;
    assert.equal(r.isError, undefined, r.content[0].text);
    return r.structuredContent;
  };
  let out = await call("write_note", { path: "Lab/W:EGFR.pdf.md", content: "x" });
  assert.deepEqual([out.path, out.renamed_from], ["Lab/W-EGFR.pdf.md", "Lab/W:EGFR.pdf.md"]);
  out = await call("create_upload_link", { path: "Lab/what?.pdf" });
  assert.deepEqual([out.path, out.renamed_from], ["Lab/what-.pdf", "Lab/what?.pdf"]);
  await r2.device("Lab/A:B.pdf", "pdf");
  out = await call("move_note", { from: "Lab/A:B.pdf", to: "Lab/A*B.pdf" });
  assert.deepEqual([out.path, out.renamed_from], ["Lab/A-B.pdf", "Lab/A*B.pdf"]);
  assert.equal(r2.objects.has("Lab/A:B.pdf"), false);
});

test("the hourly job renames bad names, file first, and links to the file follow", async () => {
  const env = { ...ACCESS_ENV, VAULT: new FakeR2(), SEARCH: new FakeD1() };
  const r2 = env.VAULT;
  const pdf = "Lab/CBC (DIFF:PLT).pdf";
  await r2.device(pdf, "pdf bytes");
  await r2.device(`${pdf}.md`, `---\ncompanion: true\nsource: "[[${pdf}]]"\n---\n![[${pdf}]]\ntext\n`);
  await r2.device("Lab/W-EGFR.md", "taken");
  await r2.device("Lab/W:EGFR.md", "note");
  await hourly(env);
  const keys = [...r2.objects.keys()].filter((k) => !k.startsWith(".")).sort();
  assert.deepEqual(keys, ["Lab/CBC (DIFF-PLT).pdf", "Lab/CBC (DIFF-PLT).pdf.md", "Lab/W-EGFR 2.md", "Lab/W-EGFR.md"]);
  const text = await (await r2.get("Lab/CBC (DIFF-PLT).pdf.md")).text();
  assert.match(text, /source: "\[\[Lab\/CBC \(DIFF-PLT\)\.pdf\]\]"/);
  assert.match(text, /!\[\[Lab\/CBC \(DIFF-PLT\)\.pdf\]\]/);
  const { changes } = await new ChangeLog(env.SEARCH).list({ source: "cron", op: "move", path: "Lab/CBC (DIFF:PLT).pdf" });
  assert.equal(changes.length, 1);
  assert.equal(changes[0].new_path, "Lab/CBC (DIFF-PLT).pdf");
});

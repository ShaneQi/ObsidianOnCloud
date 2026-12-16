import { test } from "node:test";
import assert from "node:assert/strict";
import { fileCsp, fileType } from "../web/src/index.js";

test("PDFs are not sandboxed, so Safari's PDF viewer can show them", () => {
  const csp = fileCsp(fileType("Health/Scan.pdf"));
  assert.doesNotMatch(csp, /sandbox|default-src/);
  assert.match(csp, /frame-ancestors 'self'/);
});

test("other raw files stay sandboxed", () => {
  for (const p of ["a.svg", "a.png", "a.html", "a.bin"]) assert.match(fileCsp(fileType(p)), /^sandbox;/);
});

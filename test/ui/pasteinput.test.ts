import assert from "node:assert/strict";
import { test } from "node:test";
import { cleanPaste, previewValue } from "../../src/ui/PasteInput.js";

test("cleanPaste removes bracketed-paste markers and normalises newlines", () => {
  assert.equal(cleanPaste("\x1b[200~hello\r\nworld\x1b[201~"), "hello\nworld");
  assert.equal(cleanPaste("[200~hi[201~"), "hi"); // Ink strips the ESC, leaving the rest
  assert.equal(cleanPaste("a\tb\x07c"), "a  bc");
});

test("previewValue keeps short text and summarises long text", () => {
  assert.equal(previewValue("short"), "short");
  const p = previewValue("y".repeat(5000));
  assert.ok(p.length < 700 && /more characters/.test(p));
});

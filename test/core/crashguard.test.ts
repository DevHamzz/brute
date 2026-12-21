import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isLibraryNoise, logError } from "../../src/core/crashguard.js";

test("Baileys stack traces are recognised, our own are not", () => {
  const lib = new Error("bad-request");
  lib.stack = "Error: bad-request\n    at assertNodeErrorFree (C:\\Users\\a\\brute\\node_modules\\@whiskeysockets\\baileys\\lib\\WABinary\\generic-utils.js:46:15)";
  assert.equal(isLibraryNoise(lib), true);
  assert.equal(isLibraryNoise(new Error("boom in src/agent.ts")), false);
});

test("logError appends to a file and never throws", () => {
  const f = join(mkdtempSync(join(tmpdir(), "brute-err-")), "sub", "errors.log");
  logError("unhandledRejection", new Error("x"), f);
  assert.match(readFileSync(f, "utf8"), /unhandledRejection: Error: x/);
  assert.doesNotThrow(() => logError("k", new Error("y"), "\0/bad/path"));
});

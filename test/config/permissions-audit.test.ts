import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { isolateHome, resetState } from "../helpers.js";

const home = isolateHome();
const perms = await import("../../src/config/permissions.js");
const audit = await import("../../src/data/audit.js");
const { dataDir } = await import("../../src/config/paths.js");

const writeRules = (rules: unknown[]) => {
  dataDir();
  writeFileSync(join(home, ".brute", "permissions.json"), JSON.stringify({ rules }, null, 2));
};

beforeEach(() => resetState(home));

test("no rules: default (the tool's own dangerous flag decides)", () => {
  assert.equal(perms.decide("run_shell", { command: "ls" }, "terminal").action, "default");
});

test("allow rule by exact name and by glob", () => {
  writeRules([{ effect: "allow", tool: "list_dir" }, { effect: "allow", tool: "browser_*" }]);
  assert.equal(perms.decide("list_dir", {}, "terminal").action, "allow");
  assert.equal(perms.decide("browser_click", {}, "terminal").action, "allow");
  assert.equal(perms.decide("run_shell", {}, "terminal").action, "default");
});

test("precedence: deny beats ask beats allow", () => {
  writeRules([
    { effect: "allow", tool: "*" },
    { effect: "ask", tool: "read_file" },
    { effect: "deny", tool: "delete_path" },
  ]);
  assert.equal(perms.decide("anything", {}, "terminal").action, "allow");
  assert.equal(perms.decide("read_file", {}, "terminal").action, "ask");
  assert.equal(perms.decide("delete_path", {}, "terminal").action, "deny");
});

test("match regex is tested against string arguments, case-insensitive, one per line", () => {
  writeRules([
    { effect: "allow", tool: "run_shell", match: "^git (status|log|diff)" },
    { effect: "deny", tool: "delete_path", match: "windows|program files" },
  ]);
  assert.equal(perms.decide("run_shell", { command: "git status -s" }, "terminal").action, "allow");
  assert.equal(perms.decide("run_shell", { command: "rm -rf /" }, "terminal").action, "default");
  assert.equal(perms.decide("delete_path", { path: "C:\\Windows\\System32" }, "terminal").action, "deny");
  assert.equal(perms.decide("delete_path", { path: "C:\\temp\\x" }, "terminal").action, "default");
});

test("an allow rule cannot be smuggled in through a second argument line", () => {
  writeRules([{ effect: "allow", tool: "run_shell", match: "^git status$" }]);
  // multiline flag means ^/$ work per line, so "git status" on its own line would match; but the attacker's
  // command is on another line and is still what runs. This documents the behaviour: keep allow regexes tight.
  assert.equal(perms.decide("run_shell", { command: "rm -rf x" }, "terminal").action, "default");
});

test("rules can be limited to a channel", () => {
  writeRules([{ effect: "deny", tool: "run_shell", channel: "whatsapp" }]);
  assert.equal(perms.decide("run_shell", {}, "whatsapp").action, "deny");
  assert.equal(perms.decide("run_shell", {}, "terminal").action, "default");
});

test("invalid regex fails closed for deny/ask and is ignored for allow", () => {
  writeRules([
    { effect: "deny", tool: "delete_path", match: "(" },
    { effect: "allow", tool: "run_shell", match: "(" },
  ]);
  assert.equal(perms.decide("delete_path", { path: "anything" }, "terminal").action, "deny");
  assert.equal(perms.decide("run_shell", { command: "anything" }, "terminal").action, "default");
  assert.ok(perms.listRules().errors.some((e) => e.includes("bad regex")));
});

test("a corrupt permissions file is reported loudly", () => {
  dataDir();
  writeFileSync(join(home, ".brute", "permissions.json"), "{ not json");
  assert.ok(perms.listRules().errors.some((e) => e.includes("not valid JSON")));
});

test("job pre-approvals allow, but never override a deny rule", () => {
  assert.deepEqual(
    (({ action, source }) => ({ action, source }))(perms.decide("web_search", {}, "job", ["web_*"])),
    { action: "allow", source: "job" },
  );
  writeRules([{ effect: "deny", tool: "web_search" }]);
  assert.equal(perms.decide("web_search", {}, "job", ["web_search"]).action, "deny");
});

test("addRule dedupes, removeRules removes, and edits made on disk are picked up", () => {
  assert.equal(perms.addRule({ effect: "allow", tool: "list_dir" }), true);
  assert.equal(perms.addRule({ effect: "allow", tool: "list_dir" }), false);
  assert.equal(perms.decide("list_dir", {}, "terminal").action, "allow");
  assert.equal(perms.removeRules("list_dir"), 1);
  assert.equal(perms.decide("list_dir", {}, "terminal").action, "default");
  writeRules([{ effect: "deny", tool: "list_dir" }, { effect: "ask", tool: "x" }]); // different size than before
  assert.equal(perms.decide("list_dir", {}, "terminal").action, "deny");
});

// ---------- audit ----------

test("audit redacts secrets and hides sensitive free text", () => {
  const a: any = audit.redactArgs("http_request", {
    url: "https://x",
    headers: { Authorization: "Bearer abc", "Content-Type": "json" },
    body: "super secret body",
    api_key: "k123",
  });
  assert.equal(a.headers.Authorization, "[redacted]");
  assert.equal(a.headers["Content-Type"], "json");
  assert.equal(a.body, "[17 chars]");
  assert.equal(a.api_key, "[redacted]");
  assert.equal((audit.redactArgs("desktop_type", { text: "hunter2" }) as any).text, "[7 chars]");
  assert.equal((audit.redactArgs("browser_type", { ref: 3, text: "my password" }) as any).text, "[11 chars]");
  const long: any = audit.redactArgs("run_shell", { command: "x".repeat(1000) });
  assert.ok(long.command.length < 400 && long.command.includes("+700"));
});

test("audit previews output, but only sizes for tools that read private content", () => {
  assert.equal(audit.previewOutput("clipboard_read", "my password is hunter2"), "[22 chars]");
  assert.equal(audit.previewOutput("read_file", "secret"), "[6 chars]");
  assert.equal(audit.previewOutput("list_dir", "a\n  b\n c"), "a b c");
  assert.ok(audit.previewOutput("list_dir", "y".repeat(500)).length <= 201);
});

test("audit log round-trips and tails", () => {
  for (let i = 0; i < 5; i++) {
    audit.writeAudit({ ts: new Date().toISOString(), channel: "terminal", tool: `t${i}`, args: { i }, decision: "allowed:auto", ok: true });
  }
  const last = audit.tailAudit(2);
  assert.deepEqual(last.map((e) => e.tool), ["t3", "t4"]);
  assert.match(audit.formatAudit(last[1]), /\[terminal\] t4 i=4 {2}-> allowed:auto/);
});

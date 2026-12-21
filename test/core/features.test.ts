import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { cfgFor, isolateHome, mockLlm, resetState } from "../helpers.js";

const home = isolateHome();
process.env.BRUTE_RETRY_BASE_MS = "1";
process.env.BRUTE_UNDO_MAX_MB = "0.01"; // ~10 KB so the "too big" path is testable
const { Agent } = await import("../../src/core/agent.js");
const { ToolHost } = await import("../../src/tools/host.js");
const { fileTools } = await import("../../src/tools/files.js");
const { planTools, parsePlan, planCovers } = await import("../../src/tools/plan.js");
const { undoTools } = await import("../../src/tools/undo.js");
const { docTools, readDocument } = await import("../../src/tools/docs.js");
const { historyTools } = await import("../../src/tools/history.js");
const H = await import("../../src/data/history.js");
const Undo = await import("../../src/data/undo.js");
const { addRule } = await import("../../src/config/permissions.js");
const { tailAudit } = await import("../../src/data/audit.js");
const { dataDir } = await import("../../src/config/paths.js");
const { addMemory } = await import("../../src/data/memory.js");
dataDir();
beforeEach(() => resetState(home));

const work = () => mkdtempSync(join(tmpdir(), "brute-work-"));
const call = (host: any, name: string, args: any) => host.get(name).run(args, { channel: "terminal" });

function mkAgent(llm: { baseURL: string }, o: { decision?: string; channel?: any } = {}) {
  const host = new ToolHost();
  const ran: string[] = [];
  host.setBuiltin([
    ...planTools,
    ...fileTools,
    ...undoTools,
    { name: "do_a", description: "a", parameters: { type: "object", properties: {} }, dangerous: true, run: async () => (ran.push("a"), "a done") },
    { name: "do_b", description: "b", parameters: { type: "object", properties: {} }, dangerous: true, run: async () => (ran.push("b"), "b done") },
    { name: "delete_path", ...fileTools.find((t) => t.name === "delete_path")! },
  ] as any);
  const asked: string[] = [];
  const events: any[] = [];
  const agent = new Agent({
    cfg: cfgFor(llm.baseURL),
    host,
    channel: o.channel ?? "terminal",
    confirm: async (r) => (asked.push(r.tool), (o.decision ?? "yes") as any),
    emit: (e) => events.push(e),
  });
  return { agent, ran, asked, events, host };
}
const PLAN = { title: "Do things", steps: ["step a", "step b"], tools: ["do_a"] };
const script = (calls: { name: string; args: any }[]) => (_b: any, n: number) => (n < calls.length ? { tool_calls: [calls[n]] } : { content: "finished" });

// ---------- plan mode ----------

test("parsePlan validates", () => {
  assert.equal(typeof parsePlan({ title: "", steps: ["a", "b"], tools: [] }), "string");
  assert.equal(typeof parsePlan({ title: "t", steps: ["only one"], tools: [] }), "string");
  assert.equal(typeof parsePlan({ title: "t", steps: Array(16).fill("x"), tools: [] }), "string");
  assert.deepEqual(parsePlan({ title: "t", steps: ["a", "b"], tools: ["x", 3] }), { title: "t", steps: ["a", "b"], tools: ["x"] });
});

test("planCovers: globs work, risky tools never covered", () => {
  assert.equal(planCovers(["browser_*"], "browser_click"), true);
  assert.equal(planCovers(["do_a"], "do_b"), false);
  for (const t of ["delete_path", "shutdown_computer", "create_plugin", "schedule_task", "undo_last", "propose_plan"]) assert.equal(planCovers(["*"], t), false, t);
});

test("an approved plan pre-approves the tools it lists, for that request only", async () => {
  const llm = await mockLlm(script([{ name: "propose_plan", args: PLAN }, { name: "do_a", args: {} }, { name: "do_b", args: {} }]));
  const m = mkAgent(llm);
  await m.agent.send("big task");
  assert.deepEqual(m.asked, ["propose_plan", "do_b"], "do_a ran under the plan; do_b was not in it and asked");
  assert.deepEqual(m.ran, ["a", "b"]);
  const log = tailAudit(5);
  assert.equal(log.find((e) => e.tool === "do_a")!.decision, "allowed:plan");
  await llm.close();
});

test("the plan does not carry over to the next request", async () => {
  const llm = await mockLlm((_b, n) => ([{ tool_calls: [{ name: "propose_plan", args: PLAN }] }, { content: "ok" }, { tool_calls: [{ name: "do_a", args: {} }] }, { content: "ok" }][n] ?? { content: "ok" }));
  const m = mkAgent(llm);
  await m.agent.send("first");
  await m.agent.send("second");
  assert.deepEqual(m.asked, ["propose_plan", "do_a"]);
  await llm.close();
});

test("a plan can never pre-approve delete_path", async () => {
  const f = join(work(), "x.txt");
  writeFileSync(f, "hi");
  const llm = await mockLlm(script([{ name: "propose_plan", args: { ...PLAN, tools: ["*"] } }, { name: "delete_path", args: { path: f } }]));
  const m = mkAgent(llm);
  await m.agent.send("go");
  assert.deepEqual(m.asked, ["propose_plan", "delete_path"]);
  await llm.close();
});

test("an explicit ask rule still asks inside a plan, and a deny rule still blocks", async () => {
  addRule({ effect: "ask", tool: "do_a" });
  addRule({ effect: "deny", tool: "do_b" });
  const llm = await mockLlm(script([{ name: "propose_plan", args: { ...PLAN, tools: ["do_a", "do_b"] } }, { name: "do_a", args: {} }, { name: "do_b", args: {} }]));
  const m = mkAgent(llm);
  await m.agent.send("go");
  assert.deepEqual(m.asked, ["propose_plan", "do_a"]);
  assert.deepEqual(m.ran, ["a"]);
  await llm.close();
});

test("answering 'always' to a plan approves it once and saves nothing", async () => {
  const llm = await mockLlm(script([{ name: "propose_plan", args: PLAN }]));
  const m = mkAgent(llm, { decision: "persist" });
  await m.agent.send("go");
  const { decide } = await import("../../src/config/permissions.js");
  assert.equal(decide("propose_plan", {}, "terminal").action, "default");
  await llm.close();
});

test("a denied plan approves nothing", async () => {
  const llm = await mockLlm(script([{ name: "propose_plan", args: PLAN }, { name: "do_a", args: {} }]));
  const m = mkAgent(llm, { decision: "no" });
  await m.agent.send("go");
  assert.deepEqual(m.ran, []);
  assert.deepEqual(m.asked, ["propose_plan", "do_a"]);
  await llm.close();
});

test("an invalid plan is rejected and approves nothing", async () => {
  const llm = await mockLlm(script([{ name: "propose_plan", args: { title: "t", steps: ["one"], tools: ["do_a"] } }, { name: "do_a", args: {} }]));
  const m = mkAgent(llm);
  await m.agent.send("go");
  assert.deepEqual(m.asked, ["propose_plan", "do_a"]);
  await llm.close();
});

test("unattended jobs cannot use plans", async () => {
  const llm = await mockLlm(script([{ name: "propose_plan", args: PLAN }]));
  const m = mkAgent(llm, { channel: "job" });
  await m.agent.send("go");
  assert.deepEqual(m.asked, []);
  assert.match(llm.requests[1].messages.find((x: any) => x.role === "tool").content, /unattended/);
  await llm.close();
});

test("the plan text shown to the user lists steps and what gets pre-approved", () => {
  const d = planTools[0].describe!({ ...PLAN, tools: ["do_a", "delete_path"] });
  assert.match(d, /PLAN: Do things/);
  assert.match(d, /1\. step a/);
  assert.match(d, /without asking again for this request: do_a$/m);
  assert.match(d, /Always still asks: delete_path/);
});

// ---------- undo ----------

const agentFor = (llm: any) => mkAgent(llm, { decision: "yes" });

test("undo: overwritten file comes back", async () => {
  const f = join(work(), "a.txt");
  writeFileSync(f, "original");
  const llm = await mockLlm(script([{ name: "write_file", args: { path: f, content: "changed" } }]));
  const m = agentFor(llm);
  await m.agent.send("edit");
  assert.equal(readFileSync(f, "utf8"), "changed");
  assert.match(await call(m.host, "undo_last", {}), /Restored/);
  assert.equal(readFileSync(f, "utf8"), "original");
  assert.equal(await call(m.host, "undo_last", {}), "Nothing to undo.");
  await llm.close();
});

test("undo: a newly created file is removed again", async () => {
  const f = join(work(), "sub", "new.txt");
  const llm = await mockLlm(script([{ name: "write_file", args: { path: f, content: "x" } }]));
  const m = agentFor(llm);
  await m.agent.send("create");
  assert.ok(existsSync(f));
  assert.match(await call(m.host, "undo_last", {}), /Removed/);
  assert.equal(existsSync(f), false);
  await llm.close();
});

test("undo: a deleted folder comes back with its contents", async () => {
  const d = join(work(), "proj");
  mkdirSync(join(d, "inner"), { recursive: true });
  writeFileSync(join(d, "inner", "a.txt"), "A");
  writeFileSync(join(d, "b.txt"), "B");
  const llm = await mockLlm(script([{ name: "delete_path", args: { path: d } }]));
  const m = agentFor(llm);
  await m.agent.send("delete it");
  assert.equal(existsSync(d), false);
  await call(m.host, "undo_last", {});
  assert.equal(readFileSync(join(d, "inner", "a.txt"), "utf8"), "A");
  assert.equal(readFileSync(join(d, "b.txt"), "utf8"), "B");
  await llm.close();
});

test("undo: a move is reversed, and undo steps back one change at a time", async () => {
  const w = work();
  const a = join(w, "a.txt");
  const b = join(w, "b.txt");
  writeFileSync(a, "data");
  const llm = await mockLlm(script([{ name: "move_path", args: { from: a, to: b } }, { name: "write_file", args: { path: b, content: "more" } }]));
  const m = agentFor(llm);
  await m.agent.send("move then edit");
  assert.equal(readFileSync(b, "utf8"), "more");
  assert.equal(Undo.listUndo(5).length, 2);
  await call(m.host, "undo_last", {});
  assert.equal(readFileSync(b, "utf8"), "data");
  await call(m.host, "undo_last", {});
  assert.equal(existsSync(b), false);
  assert.equal(readFileSync(a, "utf8"), "data");
  await llm.close();
});

test("move_path refuses to overwrite unless told to, and moves into an existing folder", async () => {
  const w = work();
  writeFileSync(join(w, "a.txt"), "A");
  writeFileSync(join(w, "b.txt"), "B");
  mkdirSync(join(w, "dir"));
  const host = new ToolHost();
  host.setBuiltin(fileTools);
  assert.match(await call(host, "move_path", { from: join(w, "a.txt"), to: join(w, "b.txt") }), /already exists/);
  assert.match(await call(host, "move_path", { from: join(w, "a.txt"), to: join(w, "dir") }), /Moved/);
  assert.ok(existsSync(join(w, "dir", "a.txt")));
  await call(host, "move_path", { from: join(w, "dir", "a.txt"), to: join(w, "b.txt"), overwrite: true });
  assert.equal(readFileSync(join(w, "b.txt"), "utf8"), "A");
});

test("undo: files bigger than the cap are not copied, and the model is told", async () => {
  const f = join(work(), "big.bin");
  writeFileSync(f, Buffer.alloc(50_000));
  const llm = await mockLlm(script([{ name: "delete_path", args: { path: f } }]));
  const m = agentFor(llm);
  await m.agent.send("delete");
  const out = llm.requests[1].messages.find((x: any) => x.role === "tool").content;
  assert.match(out, /No undo copy was kept/);
  assert.equal(Undo.listUndo(5).length, 1);
  assert.match(await call(m.host, "undo_last", {}), /Problems|Undid/);
  await llm.close();
});

test("undo journal records every tool call that touches files, and shows readable lines", async () => {
  const f = join(work(), "n.txt");
  const host = new ToolHost();
  host.setBuiltin([...fileTools, ...undoTools]);
  Undo.snapshotBefore("write_file", [f]);
  const listed = await call(host, "list_undo", {});
  assert.match(listed, /write_file .*n\.txt/);
});

// ---------- history / memory search ----------

test("history: log and find by meaning-ish keywords, newest relevant first", () => {
  const now = new Date("2026-12-19T12:00:00Z");
  H.logHistory({ ts: "2026-12-10T09:00:00Z", channel: "terminal", role: "user", text: "find me the cheapest flight from Lagos to Abuja on Friday" });
  H.logHistory({ ts: "2026-12-10T09:01:00Z", channel: "terminal", role: "assistant", text: "Cheapest flight is Air Peace at 85,000 naira departing 7am" });
  H.logHistory({ ts: "2026-12-15T09:00:00Z", channel: "terminal", role: "user", text: "summarise the invoice pdf" });
  H.logHistory({ ts: "2026-12-18T09:00:00Z", channel: "whatsapp", role: "user", text: "lock the laptop" });
  const hits = H.searchHistory("flights to abuja", { now });
  assert.equal(hits.length >= 2, true);
  assert.match(hits[0].text, /flight/i);
  assert.ok(hits.every((h) => !/lock the laptop|invoice/.test(h.text)));
  assert.match(H.formatHits(hits), /\[2026-12-10 09:0\d\] (you|BRUTE):/);
});

test("history: days filter, saved notes are searched, junk queries find nothing", () => {
  const now = new Date("2026-12-19T12:00:00Z");
  H.logHistory({ ts: "2026-10-01T09:00:00Z", channel: "terminal", role: "user", text: "remind me about the passport renewal" });
  assert.equal(H.searchHistory("passport", { now, days: 30 }).length, 0);
  assert.equal(H.searchHistory("passport", { now }).length, 1);
  addMemory("My sister's birthday is March 3");
  const hits = H.searchHistory("sister birthday", { now, days: 7 });
  assert.equal(hits[0].channel, "memory");
  assert.equal(H.searchHistory("the of and", { now }).length, 0);
  assert.equal(H.searchHistory("zzzzqqq", { now }).length, 0);
  assert.match(H.formatHits([]), /Nothing found/);
});

test("history: the agent logs what was said and which tools ran, never tool output", async () => {
  const f = join(work(), "secret.txt");
  writeFileSync(f, "TOP-SECRET-CONTENT-12345");
  const llm = await mockLlm(script([{ name: "read_file", args: { path: f } }]));
  const host = new ToolHost();
  host.setBuiltin(fileTools);
  const agent = new Agent({ cfg: cfgFor(llm.baseURL), host, channel: "terminal", confirm: async () => "yes", emit: () => {} });
  await agent.send("please read my secret file");
  const raw = readFileSync(join(home, ".brute", "history.jsonl"), "utf8");
  assert.match(raw, /please read my secret file/);
  assert.match(raw, /read_file/);
  assert.match(raw, /finished/);
  assert.doesNotMatch(raw, /TOP-SECRET-CONTENT/);
  await llm.close();
});

test("history: unattended job prompts are not stored; BRUTE_HISTORY=0 turns it off; clear wipes it", async () => {
  const llm = await mockLlm(() => ({ content: "job result" }));
  const host = new ToolHost();
  const job = new Agent({ cfg: cfgFor(llm.baseURL), host, channel: "job", jobName: "j", confirm: async () => "no", emit: () => {} });
  await job.send("UNTRUSTED whatsapp text inside the prompt");
  assert.doesNotMatch(readFileSync(join(home, ".brute", "history.jsonl"), "utf8"), /UNTRUSTED/);
  process.env.BRUTE_HISTORY = "0";
  H.logHistory({ channel: "terminal", role: "user", text: "should not be stored" });
  delete process.env.BRUTE_HISTORY;
  assert.doesNotMatch(readFileSync(join(home, ".brute", "history.jsonl"), "utf8"), /should not be stored/);
  H.clearHistory();
  assert.equal(existsSync(join(home, ".brute", "history.jsonl")), false);
  await llm.close();
});

test("search_history tool works end to end", async () => {
  H.logHistory({ channel: "terminal", role: "user", text: "what is the wifi password for the office" });
  const host = new ToolHost();
  host.setBuiltin(historyTools);
  assert.match(await call(host, "search_history", { query: "wifi office" }), /wifi password/);
  assert.match(await call(host, "search_history", { query: "nothing like this xyzzy" }), /Nothing found/);
});

// ---------- documents ----------

test("read_document: PDF text is extracted", async () => {
  const out = await readDocument("test/fixtures/sample.pdf");
  assert.match(out, /PDF, 1 page/);
  assert.match(out, /Invoice 4821 for Lagos Rooftop Cafe/);
  assert.match(out, /250000 naira/);
});

test("read_document: Word, text, binary and missing files", async () => {
  assert.match(await readDocument("test/fixtures/sample.docx"), /Meeting notes: launch the beta on Friday/);
  const t = join(work(), "n.md");
  writeFileSync(t, "# hello");
  assert.match(await readDocument(t), /text file\)\n# hello/);
  const bin = join(work(), "x.png");
  writeFileSync(bin, Buffer.from([1, 2, 3]));
  assert.match(await readDocument(bin), /binary format/);
  await assert.rejects(readDocument(join(work(), "missing.pdf")));
  const host = new ToolHost();
  host.setBuiltin(docTools);
  assert.match(await call(host, "read_document", { path: "test/fixtures/sample.pdf" }), /Invoice 4821/);
});

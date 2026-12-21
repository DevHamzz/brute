import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { cfgFor, isolateHome, mockLlm, resetState } from "../helpers.js";

const home = isolateHome();
const { Agent } = await import("../../src/core/agent.js");
const { ToolHost } = await import("../../src/tools/host.js");
const { addRule } = await import("../../src/config/permissions.js");
const { tailAudit } = await import("../../src/data/audit.js");
const { dataDir } = await import("../../src/config/paths.js");
dataDir();
beforeEach(() => resetState(home));

function mk(llm: { baseURL: string }, o: { dangerous?: boolean; yolo?: boolean; decision?: string; channel?: any; allowTools?: string[]; image?: boolean } = {}) {
  const host = new ToolHost();
  const ran: any[] = [];
  const asked: any[] = [];
  host.setBuiltin([
    {
      name: "danger", description: "d", parameters: { type: "object", properties: {} }, dangerous: o.dangerous ?? true,
      run: async (a: any) => (ran.push(a), "did it"),
    },
    {
      name: "snap", description: "s", parameters: { type: "object", properties: {} },
      run: async () => (o.image ? { text: "shot", images: [{ mime: "image/jpeg", base64: "QUJD" }] } : "plain"),
    },
  ]);
  const events: any[] = [];
  const agent = new Agent({
    cfg: cfgFor(llm.baseURL, { yolo: o.yolo ?? false }),
    host,
    channel: o.channel ?? "terminal",
    allowTools: o.allowTools,
    confirm: async (r) => (asked.push(r), (o.decision ?? "yes") as any),
    emit: (e) => events.push(e),
  });
  return { agent, ran, asked, events };
}
const callThenDone = (name = "danger", args: any = { x: 1 }) => (_b: any, n: number) =>
  n === 0 ? { tool_calls: [{ name, args }] } : { content: "finished" };

test("plain reply, no tools", async () => {
  const llm = await mockLlm(() => ({ content: "hi there" }));
  const { agent } = mk(llm);
  assert.equal(await agent.send("hello"), "hi there");
  await llm.close();
});

test("dangerous tool asks, runs on yes, and is audited as approved", async () => {
  const llm = await mockLlm(callThenDone());
  const { agent, ran, asked } = mk(llm);
  assert.equal(await agent.send("go"), "finished");
  assert.equal(asked.length, 1);
  assert.deepEqual(ran, [{ x: 1 }]);
  assert.equal(tailAudit(1)[0].decision, "approved");
  await llm.close();
});

test("denial: tool does not run and the model is told", async () => {
  const llm = await mockLlm(callThenDone());
  const { agent, ran } = mk(llm, { decision: "no" });
  await agent.send("go");
  assert.equal(ran.length, 0);
  const toolMsg = llm.requests[1].messages.find((m: any) => m.role === "tool");
  assert.match(toolMsg.content, /denied/);
  assert.equal(tailAudit(1)[0].decision, "denied:user");
  await llm.close();
});

test("timeout is a refusal that says so", async () => {
  const llm = await mockLlm(callThenDone());
  const { agent, ran } = mk(llm, { decision: "timeout" });
  await agent.send("go");
  assert.equal(ran.length, 0);
  assert.equal(tailAudit(1)[0].decision, "denied:timeout");
  await llm.close();
});

test("deny rule blocks even with YOLO, and never asks", async () => {
  addRule({ effect: "deny", tool: "danger" });
  const llm = await mockLlm(callThenDone());
  const { agent, ran, asked } = mk(llm, { yolo: true });
  await agent.send("go");
  assert.equal(ran.length + asked.length, 0);
  assert.match(llm.requests[1].messages.find((m: any) => m.role === "tool").content, /Blocked by a permission rule/);
  assert.equal(tailAudit(1)[0].decision, "denied:rule");
  await llm.close();
});

test("allow rule skips the prompt; ask rule forces one even with YOLO", async () => {
  addRule({ effect: "allow", tool: "danger" });
  let llm = await mockLlm(callThenDone());
  let m = mk(llm);
  await m.agent.send("go");
  assert.equal(m.asked.length, 0);
  assert.equal(m.ran.length, 1);
  assert.equal(tailAudit(1)[0].decision, "allowed:rule");
  await llm.close();

  resetState(home);
  addRule({ effect: "ask", tool: "snap" });
  llm = await mockLlm(callThenDone("snap", {}));
  m = mk(llm, { yolo: true });
  await m.agent.send("go");
  assert.equal(m.asked.length, 1);
  assert.equal(m.asked[0].explicit, true);
  await llm.close();
});

test("YOLO skips default confirmations only", async () => {
  const llm = await mockLlm(callThenDone());
  const { agent, asked, ran } = mk(llm, { yolo: true });
  await agent.send("go");
  assert.equal(asked.length, 0);
  assert.equal(ran.length, 1);
  assert.equal(tailAudit(1)[0].decision, "allowed:yolo");
  await llm.close();
});

test("'always' skips later prompts in the session; 'persist' writes a rule", async () => {
  let llm = await mockLlm((_b, n) => (n < 2 ? { tool_calls: [{ name: "danger", args: { n } }] } : { content: "ok" }));
  let m = mk(llm, { decision: "always" });
  await m.agent.send("go");
  assert.equal(m.asked.length, 1);
  assert.equal(m.ran.length, 2);
  await llm.close();

  llm = await mockLlm(callThenDone());
  m = mk(llm, { decision: "persist" });
  await m.agent.send("go");
  const { decide } = await import("../../src/config/permissions.js");
  assert.equal(decide("danger", {}, "terminal").action, "allow");
  assert.equal(tailAudit(1)[0].decision, "approved:saved");
  await llm.close();
});

test("job channel: pre-approved tools run unattended, others still ask", async () => {
  const llm = await mockLlm(callThenDone());
  const m = mk(llm, { channel: "job", allowTools: ["danger"] });
  await m.agent.send("go");
  assert.equal(m.asked.length, 0);
  assert.equal(tailAudit(1)[0].decision, "allowed:job");
  await llm.close();
});

test("unknown tool and malformed JSON arguments are reported back to the model", async () => {
  let llm = await mockLlm(callThenDone("nope", {}));
  let m = mk(llm);
  await m.agent.send("go");
  assert.match(llm.requests[1].messages.find((x: any) => x.role === "tool").content, /Unknown tool/);
  await llm.close();

  llm = await mockLlm((_b, n) => (n === 0 ? { tool_calls: [{ name: "danger", args: "{bad json" }] } : { content: "k" }));
  m = mk(llm);
  await m.agent.send("go");
  assert.equal(m.ran.length, 0);
  assert.match(llm.requests[1].messages.find((x: any) => x.role === "tool").content, /valid JSON/);
  await llm.close();
});

test("tool images arrive as a user message right AFTER the tool message", async () => {
  const llm = await mockLlm(callThenDone("snap", {}));
  const { agent } = mk(llm, { image: true });
  await agent.send("look");
  const msgs = llm.requests[1].messages;
  const ti = msgs.findIndex((m: any) => m.role === "tool");
  assert.equal(msgs[ti + 1].role, "user");
  assert.equal(msgs[ti + 1].content[1].type, "image_url");
  assert.match(msgs[ti + 1].content[1].image_url.url, /^data:image\/jpeg;base64,QUJD$/);
  await llm.close();
});

test("only the newest screenshot stays in history", async () => {
  const llm = await mockLlm((_b, n) => (n < 3 ? { tool_calls: [{ name: "snap", args: {} }] } : { content: "done" }));
  const { agent } = mk(llm, { image: true });
  await agent.send("look three times");
  const last = llm.requests[llm.requests.length - 1].messages;
  const withImg = last.filter((m: any) => Array.isArray(m.content) && m.content.some((p: any) => p.type === "image_url"));
  assert.equal(withImg.length, 1);
  assert.ok(last.some((m: any) => typeof m.content === "string" && m.content.includes("earlier screenshot was removed")));
  await llm.close();
});

test("abort stops the loop and does not run the tool", async () => {
  const ctl = new AbortController();
  const llm = await mockLlm(callThenDone(), 50);
  const { agent, ran } = mk(llm, { yolo: true });
  const p = agent.send("go", { signal: ctl.signal });
  setTimeout(() => ctl.abort(), 10);
  await p;
  assert.equal(ran.length, 0);
  await llm.close();
});

test("API errors become a readable error event", async () => {
  const llm = await mockLlm(() => ({ content: "x" }));
  const { agent, events } = mk({ baseURL: llm.baseURL.replace(/:\d+/, ":1") });
  await agent.send("go");
  assert.ok(events.some((e) => e.type === "error"));
  await llm.close();
});

test("system prompt differs per channel", async () => {
  const llm = await mockLlm(() => ({ content: "k" }));
  await mk(llm, { channel: "whatsapp" }).agent.send("x");
  await mk(llm, { channel: "job" }).agent.send("x");
  assert.match(llm.requests[0].messages[0].content, /PHONE over WhatsApp/);
  assert.match(llm.requests[1].messages[0].content, /UNATTENDED/);
  await llm.close();
});

import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { cfgFor, isolateHome, mockLlm, resetState } from "../helpers.js";

const home = isolateHome();
process.env.BRUTE_RETRY_BASE_MS = "1";
const { Llm, isQuotaExhausted, isRetryable } = await import("../../src/core/llm.js");
const { Agent } = await import("../../src/core/agent.js");
const { ToolHost } = await import("../../src/tools/host.js");
const { routeModel, looksSimple } = await import("../../src/core/router.js");
const U = await import("../../src/core/usage.js");
const { dataDir } = await import("../../src/config/paths.js");
dataDir();
beforeEach(() => resetState(home));

const P = { messages: [{ role: "user", content: "hi" }] as any };

test("retries a 503 and then succeeds, telling the user", async () => {
  const llm = await mockLlm((_b, n) => (n < 2 ? { status: 503 } : { content: "ok" }));
  const notices: string[] = [];
  const r = await new Llm(cfgFor(llm.baseURL)).chat(P, { notice: (t) => notices.push(t) });
  assert.equal(r.message?.content, "ok");
  assert.equal(llm.requests.length, 3);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /Mock is overloaded \(503\)\. Retrying in \d+s… \(1\/3\)/);
  await llm.close();
});

test("429 honours Retry-After and says rate limited", async () => {
  const llm = await mockLlm((_b, n) => (n === 0 ? { status: 429, headers: { "retry-after": "0.001" }, errorMessage: "Rate limit reached for requests per minute" } : { content: "ok" }));
  const notices: string[] = [];
  const r = await new Llm(cfgFor(llm.baseURL)).chat(P, { notice: (t) => notices.push(t) });
  assert.equal(r.message?.content, "ok");
  assert.match(notices[0], /rate limited/);
  await llm.close();
});

test("does not retry client errors (401, 400)", async () => {
  for (const status of [401, 400]) {
    const llm = await mockLlm(() => ({ status }));
    await assert.rejects(new Llm(cfgFor(llm.baseURL, { fallbackModel: "fb" })).chat(P), (e: any) => e.status === status);
    assert.equal(llm.requests.length, 1, `status ${status} must not be retried or failed over`);
    await llm.close();
  }
});

test("daily quota exhaustion skips retries and goes straight to the fallback", async () => {
  const llm = await mockLlm((b) => (b.model === "main" ? { status: 429, errorMessage: "You exceeded your current quota (requests per day)" } : { content: "from fallback" }));
  const r = await new Llm(cfgFor(llm.baseURL, { model: "main", fallbackModel: "fb" })).chat(P, {});
  assert.equal(r.message?.content, "from fallback");
  assert.equal(r.model, "fb");
  assert.equal(llm.requests.filter((x) => x.model === "main").length, 1);
  await llm.close();
});

test("falls back to the second model after the retries run out, then sticks to it for a while", async () => {
  const llm = await mockLlm((b) => (b.model === "main" ? { status: 503 } : { content: "fb answer" }));
  let now = 1_000_000;
  const c = new Llm(cfgFor(llm.baseURL, { model: "main", fallbackModel: "fb" }), { now: () => now });
  const notices: string[] = [];
  const r = await c.chat(P, { notice: (t) => notices.push(t) });
  assert.equal(r.model, "fb");
  assert.ok(notices.some((t) => /Switching to fb/.test(t)));
  const mainCalls = llm.requests.filter((x) => x.model === "main").length;
  assert.equal(mainCalls, 4);
  await c.chat(P, {});
  assert.equal(llm.requests.filter((x) => x.model === "main").length, mainCalls, "within 2 minutes it should not retry main again");
  now += 130_000;
  await c.chat(P, {}); // main is tried again after the cool-down
  assert.equal(llm.requests.filter((x) => x.model === "main").length, mainCalls + 4);
  await llm.close();
});

test("without a fallback, the final error is thrown after retrying", async () => {
  const llm = await mockLlm(() => ({ status: 503 }));
  await assert.rejects(new Llm(cfgFor(llm.baseURL)).chat(P), (e: any) => e.status === 503);
  assert.equal(llm.requests.length, 4);
  await llm.close();
});

test("network failure is retried; abort is not", async () => {
  const dead = new Llm(cfgFor("http://127.0.0.1:1/v1"));
  const notices: string[] = [];
  await assert.rejects(dead.chat(P, { notice: (t) => notices.push(t) }));
  assert.equal(notices.length, 3);
  assert.match(notices[0], /unreachable/);
  const ctl = new AbortController();
  ctl.abort();
  assert.equal(isRetryable(new Error("x"), ctl.signal), false);
});

test("helpers: retryable statuses and quota detection", () => {
  assert.equal(isRetryable({ status: 503 }), true);
  assert.equal(isRetryable({ status: 404 }), false);
  assert.equal(isQuotaExhausted({ status: 429, message: "Quota exceeded: requests per day" }), true);
  assert.equal(isQuotaExhausted({ status: 429, message: "Too many requests per minute" }), false);
});

test("agent: retry notices become info events and the turn completes", async () => {
  const llm = await mockLlm((_b, n) => (n === 0 ? { status: 503 } : { content: "done" }));
  const events: any[] = [];
  const agent = new Agent({ cfg: cfgFor(llm.baseURL), host: new ToolHost(), channel: "terminal", confirm: async () => "yes", emit: (e) => events.push(e) });
  assert.equal(await agent.send("hello there"), "done");
  assert.ok(events.some((e) => e.type === "info" && /overloaded/.test(e.text)));
  await llm.close();
});

test("agent: a failed call reports a helpful error", async () => {
  const llm = await mockLlm(() => ({ status: 503 }));
  const events: any[] = [];
  const agent = new Agent({ cfg: cfgFor(llm.baseURL), host: new ToolHost(), channel: "terminal", confirm: async () => "yes", emit: (e) => events.push(e) });
  await agent.send("hello");
  const err = events.find((e) => e.type === "error");
  assert.match(err.text, /overloaded right now \(503\).*FALLBACK_MODEL/);
  await llm.close();
});

// ---------- router ----------

test("looksSimple: chat is simple, work is not", () => {
  for (const t of ["hey", "what do you do?", "explain how a hash map works", "tell me a joke", "thanks!"]) assert.equal(looksSimple(t), true, t);
  for (const t of ["open spotify", "lock my laptop", "send mum a message", "read C:\\notes.txt", "https://example.com summarise", "/help", "what's on my screen", "remind me at 5", "x".repeat(300)])
    assert.equal(looksSimple(t), false, t);
});

test("routeModel picks fast only for a simple first step and never after escalation", () => {
  const base = { strong: "big", fast: "small", escalated: false };
  assert.deepEqual(routeModel({ ...base, firstStepText: "hi" }), { model: "small", routed: true });
  assert.deepEqual(routeModel({ ...base, firstStepText: "open chrome" }), { model: "big", routed: false });
  assert.equal(routeModel({ ...base, firstStepText: undefined }).model, "big");
  assert.equal(routeModel({ ...base, firstStepText: "hi", escalated: true }).model, "big");
  assert.equal(routeModel({ strong: "big", fast: "", firstStepText: "hi", escalated: false }).model, "big");
});

test("agent: simple chat is answered by the fast model, work by the main model", async () => {
  const llm = await mockLlm(() => ({ content: "k" }));
  const agent = new Agent({ cfg: cfgFor(llm.baseURL, { model: "big", fastModel: "small" }), host: new ToolHost(), channel: "terminal", confirm: async () => "yes", emit: () => {} });
  await agent.send("hey there");
  await agent.send("open notepad please");
  assert.deepEqual(llm.requests.map((r) => r.model), ["small", "big"]);
  await llm.close();
});

test("agent: if the fast model asks for a tool, the step is redone on the main model", async () => {
  const llm = await mockLlm((b, n) => (b.model === "small" ? { tool_calls: [{ name: "snap", args: {} }] } : n < 2 ? { tool_calls: [{ name: "snap", args: {} }] } : { content: "done" }));
  const host = new ToolHost();
  let ran = 0;
  host.setBuiltin([{ name: "snap", description: "s", parameters: { type: "object", properties: {} }, run: async () => (ran++, "x") }]);
  const events: any[] = [];
  const agent = new Agent({ cfg: cfgFor(llm.baseURL, { model: "big", fastModel: "small" }), host, channel: "terminal", confirm: async () => "yes", emit: (e) => events.push(e) });
  assert.equal(await agent.send("tell me about it"), "done");
  assert.deepEqual(llm.requests.map((r) => r.model), ["small", "big", "big"]);
  assert.equal(ran, 1, "the fast model's tool call must not have been executed");
  await llm.close();
});

// ---------- usage ----------

test("usage: records provider token counts, aggregates per day and per model", async () => {
  const llm = await mockLlm(() => ({ content: "k", usage: { prompt_tokens: 120, completion_tokens: 30 } }));
  const c = new Llm(cfgFor(llm.baseURL, { model: "m1" }));
  await c.chat(P);
  await c.chat(P);
  const u = U.usageFor();
  assert.deepEqual([u.prompt, u.completion, u.total, u.requests, u.estimated], [240, 60, 300, 2, false]);
  assert.equal(u.models.m1, 300);
  await llm.close();
});

test("usage: estimates when the provider sends no numbers, and flags it", async () => {
  const llm = await mockLlm(() => ({ content: "a reply of some length" }));
  await new Llm(cfgFor(llm.baseURL)).chat(P);
  const u = U.usageFor();
  assert.ok(u.total > 0);
  assert.equal(u.estimated, true);
  await llm.close();
});

test("usage: budget levels and report", () => {
  U.recordUsage("m", 700, 100);
  assert.equal(U.budgetStatus({ dailyTokenBudget: 0 }).level, "none");
  assert.equal(U.budgetStatus({ dailyTokenBudget: 10_000 }).level, "ok");
  assert.equal(U.budgetStatus({ dailyTokenBudget: 1000 }).level, "warn");
  assert.equal(U.budgetStatus({ dailyTokenBudget: 800 }).level, "over");
  const rep = U.usageReport({ dailyTokenBudget: 1000 });
  assert.match(rep, /Today: 800 tokens/);
  assert.match(rep, /Budget: 80% of 1.0k\/day \(getting close\)/);
  assert.match(rep, /Last 7 days/);
  assert.equal(U.compactNumber(12345), "12k");
});

test("agent warns once when the budget is nearly used", async () => {
  U.recordUsage("m", 900, 0);
  const llm = await mockLlm(() => ({ content: "k", usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  const events: any[] = [];
  const agent = new Agent({ cfg: cfgFor(llm.baseURL, { dailyTokenBudget: 1000 }), host: new ToolHost(), channel: "terminal", confirm: async () => "yes", emit: (e) => events.push(e) });
  await agent.send("hi");
  await agent.send("hi again");
  assert.equal(events.filter((e) => e.type === "info" && /token budget/.test(e.text)).length, 1);
  await llm.close();
});

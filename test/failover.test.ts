import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { cfgFor, isolateHome, mockLlm, resetState } from "./helpers.js";

const home = isolateHome();
process.env.BRUTE_RETRY_BASE_MS = "1";
const { Llm, canFailOver } = await import("../src/llm.js");
beforeEach(() => resetState(home));
const P = { messages: [{ role: "user", content: "hi" }] as any };
const backup = (url: string, id = "gemini", label = "Gemini") => ({ id, label, apiKey: "k2", baseURL: url, model: "b-model" });

test("switches to the next provider when the first keeps failing, and says so", async () => {
  const a = await mockLlm(() => ({ status: 503 }));
  const b = await mockLlm(() => ({ content: "from backup" }));
  const notices: string[] = [];
  const r = await new Llm(cfgFor(a.baseURL, { backups: [backup(b.baseURL)] })).chat(P, { notice: (t) => notices.push(t) });
  assert.equal(r.message?.content, "from backup");
  assert.equal(r.provider, "Gemini");
  assert.equal(r.model, "b-model");
  assert.equal(a.requests.length, 2, "only one retry on the main provider when a backup exists");
  assert.ok(notices.some((n) => /Mock is overloaded/.test(n)));
  assert.ok(notices.some((n) => /Mock failed \(503\)\. Switching to Gemini/.test(n)));
  await Promise.all([a.close(), b.close()]);
});

test("a provider that failed is skipped for a while, then tried again", async () => {
  let t = 1_000_000;
  const a = await mockLlm((_b, n) => (n < 2 ? { status: 503 } : { content: "main is back" }));
  const b = await mockLlm(() => ({ content: "backup" }));
  const llm = new Llm(cfgFor(a.baseURL, { backups: [backup(b.baseURL)] }), { now: () => t });
  assert.equal((await llm.chat(P)).message?.content, "backup");
  const before = a.requests.length;
  assert.equal((await llm.chat(P)).message?.content, "backup"); // main is cooling off: not even tried
  assert.equal(a.requests.length, before);
  assert.deepEqual(llm.health().map((h) => h.ok), [false, true]);
  t += 121_000;
  assert.equal((await llm.chat(P)).message?.content, "main is back");
  assert.deepEqual(llm.health().map((h) => h.ok), [true, true]);
  await Promise.all([a.close(), b.close()]);
});

test("a rejected key (401) on the main provider fails over instead of stopping", async () => {
  const a = await mockLlm(() => ({ status: 401 }));
  const b = await mockLlm(() => ({ content: "ok" }));
  const notices: string[] = [];
  const r = await new Llm(cfgFor(a.baseURL, { backups: [backup(b.baseURL)] })).chat(P, { notice: (t) => notices.push(t) });
  assert.equal(r.message?.content, "ok");
  assert.ok(notices.some((n) => /rejected the API key/.test(n)));
  await Promise.all([a.close(), b.close()]);
});

test("a slow provider is treated as not responding (timeout) and the next one answers", async () => {
  process.env.BRUTE_TIMEOUT_MS = "150";
  try {
    const slow = await mockLlm(() => ({ content: "late" }), 1500);
    const fast = await mockLlm(() => ({ content: "quick" }));
    const t0 = Date.now();
    const r = await new Llm(cfgFor(slow.baseURL, { backups: [backup(fast.baseURL)] })).chat(P);
    assert.equal(r.message?.content, "quick");
    assert.ok(Date.now() - t0 < 1200, "did not wait for the slow provider");
    await Promise.all([slow.close(), fast.close()]);
  } finally {
    delete process.env.BRUTE_TIMEOUT_MS;
  }
});

test("when every provider fails the first provider's error is reported", async () => {
  const a = await mockLlm(() => ({ status: 401 }));
  const b = await mockLlm(() => ({ status: 503 }));
  await assert.rejects(new Llm(cfgFor(a.baseURL, { backups: [backup(b.baseURL)] })).chat(P), (e: any) => e.status === 401);
  await Promise.all([a.close(), b.close()]);
});

test("a bad request (400) does not fail over", async () => {
  const a = await mockLlm(() => ({ status: 400 }));
  const b = await mockLlm(() => ({ content: "should not be reached" }));
  await assert.rejects(new Llm(cfgFor(a.baseURL, { backups: [backup(b.baseURL)] })).chat(P), (e: any) => e.status === 400);
  assert.equal(b.requests.length, 0);
  await Promise.all([a.close(), b.close()]);
  assert.equal(canFailOver({ status: 400 }), false);
});

test("strategy=fastest prefers the provider that has been answering quicker", async () => {
  let t = 0;
  const a = await mockLlm(() => ({ content: "A" }));
  const b = await mockLlm(() => ({ content: "B" }));
  const llm = new Llm(cfgFor(a.baseURL, { strategy: "fastest", backups: [backup(b.baseURL)] }), { now: () => (t += 500) });
  // Unmeasured providers are each tried once; by now the clock makes both look equally slow.
  const order = () => llm.order().map((e) => e.label);
  await llm.chat(P);
  await llm.chat(P);
  const first = order();
  assert.equal(first.length, 2);
  // Make the main provider measurably slower, then check the order flips.
  (llm as any).eps[0].ewma = 5000;
  (llm as any).eps[1].ewma = 200;
  assert.deepEqual(order(), ["Gemini", "Mock"]);
  assert.equal((await llm.chat(P)).message?.content, "B");
  await Promise.all([a.close(), b.close()]);
});

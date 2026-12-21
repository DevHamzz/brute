import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { cfgFor, isolateHome, mockLlm, resetState } from "../helpers.js";

const home = isolateHome();
process.env.BRUTE_RETRY_BASE_MS = "1";
const { Llm, canFailOver } = await import("../../src/core/llm.js");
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

// ---- streaming ----
import { createServer } from "node:http";

async function sseServer(handler: (body: any, res: any, n: number) => void) {
  let n = 0;
  const srv = createServer((req, res) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => handler(JSON.parse(b || "{}"), res, n++));
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as any).port;
  return { baseURL: `http://127.0.0.1:${port}/v1`, close: () => new Promise<void>((r) => (srv.closeAllConnections?.(), srv.close(() => r()))) };
}
const sse = (res: any, chunks: any[]) => {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const c of chunks) res.write(`data: ${JSON.stringify(c)}\n\n`);
  res.end("data: [DONE]\n\n");
};
const delta = (d: any, extra: any = {}) => ({ id: "x", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta: d }], ...extra });

test("streaming: text arrives in pieces and is rebuilt into the full message", async () => {
  const s = await sseServer((body, res) => {
    assert.equal(body.stream, true);
    sse(res, [delta({ content: "Hel" }), delta({ content: "lo " }), delta({ content: "there" }), { ...delta({}), usage: { prompt_tokens: 10, completion_tokens: 3 } }]);
  });
  const got: string[] = [];
  const r = await new Llm(cfgFor(s.baseURL)).chat(P, { onToken: (d) => got.push(d) });
  assert.deepEqual(got, ["Hel", "lo ", "there"]);
  assert.equal(r.message?.content, "Hello there");
  await s.close();
});

test("streaming: tool calls split across chunks are reassembled", async () => {
  const s = await sseServer((_b, res) =>
    sse(res, [
      delta({ tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "read_", arguments: '{"pa' } }] }),
      delta({ tool_calls: [{ index: 0, function: { name: "file", arguments: 'th":"a.txt"}' } }] }),
      delta({ tool_calls: [{ index: 1, id: "c2", type: "function", function: { name: "list_dir", arguments: "" } }] }),
    ]),
  );
  const r = await new Llm(cfgFor(s.baseURL)).chat(P, { onToken: () => {} });
  const tc = r.message?.tool_calls as any[];
  assert.equal(tc.length, 2);
  assert.deepEqual([tc[0].id, tc[0].function.name, tc[0].function.arguments], ["c1", "read_file", '{"path":"a.txt"}']);
  assert.deepEqual([tc[1].function.name, tc[1].function.arguments], ["list_dir", "{}"]);
  await s.close();
});

test("streaming: a provider that rejects streaming is used without it from then on", async () => {
  const seen: boolean[] = [];
  const s = await sseServer((body, res) => {
    seen.push(!!body.stream);
    if (body.stream) {
      res.writeHead(400, { "content-type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "stream_options not supported" } }));
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "plain" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
  });
  const llm = new Llm(cfgFor(s.baseURL));
  assert.equal((await llm.chat(P, { onToken: () => {} })).message?.content, "plain");
  await llm.chat(P, { onToken: () => {} });
  assert.deepEqual(seen, [true, false, false]); // tried once, then remembered
  await s.close();
});

test("streaming: a stream that stalls is cut and the next provider answers", async () => {
  process.env.BRUTE_STREAM_IDLE_MS = "150";
  try {
    const stall = await sseServer((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(delta({ content: "partial" }))}\n\n`); // then silence
    });
    const ok = await sseServer((_b, res) => sse(res, [delta({ content: "recovered" })]));
    try {
      let resets = 0;
      const t0 = Date.now();
      const r = await new Llm(cfgFor(stall.baseURL, { backups: [backup(ok.baseURL)] })).chat(P, { onToken: () => {}, onReset: () => resets++ });
      assert.equal(r.message?.content, "recovered");
      assert.ok(resets >= 2, "screen was told to drop the partial text before the next provider started");
      assert.ok(Date.now() - t0 < 3000);
    } finally {
      await Promise.all([stall.close(), ok.close()]);
    }
  } finally {
    delete process.env.BRUTE_STREAM_IDLE_MS;
  }
});

test("streaming: a server that ignores stream:true and replies in one piece still works", async () => {
  const s = await sseServer((_b, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: "x", object: "chat.completion", created: 1, model: "m", choices: [{ index: 0, message: { role: "assistant", content: "one piece" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2 } }));
  });
  const r = await new Llm(cfgFor(s.baseURL)).chat(P, { onToken: () => {} });
  assert.equal(r.message?.content, "one piece");
  await s.close();
});

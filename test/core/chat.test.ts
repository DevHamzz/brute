import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { cfgFor, FakeWA, isolateHome, resetState, waitFor } from "../helpers.js";

const home = isolateHome();
const { RemoteController } = await import("../../src/channels/remote.js");
const { RunQueue } = await import("../../src/core/queue.js");
const { updateSettings, getSettings } = await import("../../src/config/settings.js");
const { transcribe, sttAvailable, baseMime } = await import("../../src/voice/stt.js");
const { TelegramBot } = await import("../../src/channels/telegram.js");
const { dataDir } = await import("../../src/config/paths.js");
dataDir();
beforeEach(() => resetState(home));
const on = () => updateSettings((s) => void (s.remote.enabled = true));

// ---------- voice notes over WhatsApp ----------

function voiceSetup(transcribeImpl?: (b: Buffer, m: string) => Promise<string>) {
  const wa = new FakeWA();
  const sentToAgent: string[] = [];
  const toolCalls: string[] = [];
  const agent: any = {
    send: async (t: string) => (sentToAgent.push(t), "ok:" + t.slice(0, 30)),
    callTool: async (tool: string) => (toolCalls.push(tool), { ok: true, output: "x", images: [] }),
    reset() {},
  };
  const rc = new RemoteController({ wa: wa as any, queue: new RunQueue(), makeAgent: () => agent, log: () => {}, transcribe: transcribeImpl });
  rc.attach();
  const voice = (over: any = {}) => wa.msg({ text: "", voice: { download: async () => ({ buffer: Buffer.from("OggS"), mime: "audio/ogg; codecs=opus" }) }, ...over } as any);
  return { wa, rc, sentToAgent, toolCalls, voice };
}

test("voice note: transcribed, echoed back as 'Heard', then run as a tagged request", async () => {
  on();
  const v = voiceSetup(async (b, m) => (assert.equal(m, "audio/ogg; codecs=opus"), "open notepad and write hello"));
  await v.rc.onInbound(v.voice());
  assert.match(v.wa.sent[0].text, /🎤 Heard: "open notepad and write hello"/);
  assert.match(v.sentToAgent[0], /^\[Voice note, transcribed automatically.*mishearings.*\] open notepad and write hello$/);
});

test("voice note can never answer an approval, and the approval stays pending for a typed answer", async () => {
  on();
  const v = voiceSetup(async () => "yes");
  const p = v.rc.askOwner("delete everything", "BRUTE");
  await v.rc.onInbound(v.voice());
  assert.match(v.wa.lastText(), /voice notes can't approve/);
  assert.deepEqual(v.sentToAgent, []);
  await v.rc.onInbound(v.wa.msg({ text: "NO" }));
  assert.equal(await p, "no");
});

test("a spoken slash command is plain text for the model, never a fast command", async () => {
  on();
  const v = voiceSetup(async () => "/lock");
  await v.rc.onInbound(v.voice());
  assert.deepEqual(v.toolCalls, []);
  assert.match(v.sentToAgent[0], /\] \/lock$/);
});

test("voice note problems are explained: no STT, failure, silence, stranger, stale", async () => {
  on();
  let v = voiceSetup(undefined);
  await v.rc.onInbound(v.voice());
  assert.match(v.wa.lastText(), /Voice notes aren't set up/);

  v = voiceSetup(async () => {
    throw new Error("transcription failed (429): slow down");
  });
  await v.rc.onInbound(v.voice());
  assert.match(v.wa.lastText(), /Couldn't transcribe that voice note: transcription failed \(429\)/);

  v = voiceSetup(async () => "   ");
  await v.rc.onInbound(v.voice());
  assert.match(v.wa.lastText(), /couldn't hear any words/);

  v = voiceSetup(async () => "hi");
  await v.rc.onInbound(v.voice({ jid: "2349999999999@s.whatsapp.net", fromMe: false }));
  await v.rc.onInbound(v.voice({ ts: Math.floor(Date.now() / 1000) - 900 }));
  assert.equal(v.wa.sent.length, 0);
});

// ---------- speech-to-text ----------

test("whisper: sends a multipart upload to /audio/transcriptions and returns the text", async () => {
  let seen = { url: "", auth: "", body: "" };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      seen = { url: req.url ?? "", auth: String(req.headers.authorization), body: Buffer.concat(chunks).toString("latin1") };
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ text: " hello from the mic " }));
    });
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const cfg = cfgFor(base, { stt: { kind: "whisper", model: "whisper-test", apiKey: "sk-x", baseURL: base } });
  assert.equal(await transcribe(cfg, Buffer.from("OggSdata"), "audio/ogg; codecs=opus"), "hello from the mic");
  assert.equal(seen.url, "/v1/audio/transcriptions");
  assert.equal(seen.auth, "Bearer sk-x");
  assert.match(seen.body, /name="model"\r\n\r\nwhisper-test/);
  assert.match(seen.body, /filename="voice\.ogg"/);
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

test("whisper errors become readable messages", async () => {
  const server = http.createServer((_q, res) => {
    res.statusCode = 429;
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ error: { message: "audio quota hit" } }));
  });
  await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  process.env.BRUTE_NO_RETRY = "1";
  await assert.rejects(transcribe(cfgFor(base, { stt: { kind: "whisper", model: "w", apiKey: "k", baseURL: base } }), Buffer.from("x"), "audio/ogg"), /transcription failed \(429\): audio quota hit/);
  server.closeAllConnections();
  await new Promise((ok) => server.close(ok));
});

test("gemini: audio goes inline as base64 with the key in a header; text parts are joined", async () => {
  let req: any;
  const fake: any = async (url: string, init: any) => {
    req = { url, init, body: JSON.parse(init.body) };
    return { ok: true, status: 200, text: async () => "", json: async () => ({ candidates: [{ content: { parts: [{ text: "send mum" }, { text: "a message" }] } }] }) };
  };
  const cfg = cfgFor("http://x/v1", { stt: { kind: "gemini", model: "gem-1", apiKey: "gk", baseURL: "" } });
  assert.equal(await transcribe(cfg, Buffer.from("abc"), "audio/ogg; codecs=opus", fake), "send mum a message");
  assert.match(req.url, /models\/gem-1:generateContent$/);
  assert.equal(req.init.headers["x-goog-api-key"], "gk");
  const inline = req.body.contents[0].parts[1].inline_data;
  assert.deepEqual(inline, { mime_type: "audio/ogg", data: Buffer.from("abc").toString("base64") });
  const bad: any = async () => ({ ok: false, status: 400, text: async () => "unsupported", json: async () => ({}) });
  await assert.rejects(transcribe(cfg, Buffer.from("abc"), "audio/ogg", bad), /Gemini transcription failed \(400\): unsupported/);
});

test("stt: off, empty audio, mime helper", async () => {
  const off = cfgFor("http://x/v1");
  assert.equal(sttAvailable(off), false);
  await assert.rejects(transcribe(off, Buffer.from("x"), "audio/ogg"), /speech-to-text is off/);
  await assert.rejects(transcribe(cfgFor("http://x/v1", { stt: { kind: "gemini", model: "m", apiKey: "k", baseURL: "" } }), Buffer.alloc(0), "audio/ogg"), /empty/);
  assert.equal(baseMime("Audio/OGG; codecs=opus"), "audio/ogg");
});

// ---------- Telegram ----------

/** A fake Telegram Bot API. */
function fakeTelegram() {
  const state = {
    updates: [] as any[],
    sent: [] as { chat_id: number; text: string }[],
    uploads: [] as { method: string; chat_id: string; caption?: string; field: string; filename: string }[],
    failWith: undefined as undefined | { status: number; code: number; description: string },
    files: { "voice-1": Buffer.from("OGGDATA") } as Record<string, Buffer>,
    getUpdatesCalls: 0,
  };
  const reply = (body: any, status = 200) => ({ ok: status < 400, status, json: async () => body, text: async () => JSON.stringify(body), arrayBuffer: async () => new ArrayBuffer(0) });
  const fetchImpl: any = async (url: string, init: any = {}) => {
    const method = url.split("/").pop()!;
    if (url.includes("/file/bot")) return { ok: true, status: 200, arrayBuffer: async () => state.files["voice-1"].buffer.slice(state.files["voice-1"].byteOffset, state.files["voice-1"].byteOffset + state.files["voice-1"].length) };
    if (state.failWith && method === "getUpdates") return reply({ ok: false, error_code: state.failWith.code, description: state.failWith.description }, state.failWith.status);
    if (init.body instanceof FormData) {
      const f = init.body;
      const field = f.has("photo") ? "photo" : "document";
      state.uploads.push({ method, chat_id: String(f.get("chat_id")), caption: f.get("caption") as string | undefined, field, filename: (f.get(field) as File).name });
      return reply({ ok: true, result: {} });
    }
    const body = init.body ? JSON.parse(init.body) : {};
    switch (method) {
      case "getMe":
        return reply({ ok: true, result: { username: "brute_test_bot" } });
      case "getUpdates": {
        state.getUpdatesCalls++;
        const out = state.updates.filter((u) => u.update_id >= body.offset);
        return reply({ ok: true, result: out });
      }
      case "sendMessage":
        state.sent.push({ chat_id: body.chat_id, text: body.text });
        return reply({ ok: true, result: {} });
      case "getFile":
        return reply({ ok: true, result: { file_path: "voice/file_1.oga" } });
    }
    return reply({ ok: false, description: "unknown method" }, 404);
  };
  return { state, fetchImpl };
}

const OWNER = { id: 4242, first_name: "Marcus", is_bot: false };
const tgMsg = (id: number, from: any, text: string, extra: any = {}) => ({ update_id: id, message: { message_id: id, from, chat: { id: from.id, type: "private" }, date: Math.floor(Date.now() / 1000), text, ...extra } });

async function mkBot() {
  const fake = fakeTelegram();
  const bot = new TelegramBot({ token: "123:ABC", fetchImpl: fake.fetchImpl, pollSeconds: 0 });
  await bot.start();
  return { bot, ...fake };
}

test("pairing: wrong code is refused, right code binds the account", async () => {
  const { bot, state } = await mkBot();
  assert.equal(bot.username, "brute_test_bot");
  assert.equal(bot.paired, false);
  const code = bot.beginPairing();
  assert.match(code, /^\d{6}$/);
  state.updates.push(tgMsg(1, OWNER, `/pair ${code === "000000" ? "111111" : "000000"}`));
  await waitFor(() => state.sent.length === 1);
  assert.equal(state.sent[0].text, "Wrong code.");
  assert.equal(bot.paired, false);
  state.updates.push(tgMsg(2, OWNER, `/pair ${code}`));
  await waitFor(() => bot.paired);
  assert.equal(getSettings().telegram.ownerId, 4242);
  assert.equal(getSettings().telegram.ownerName, "Marcus");
  assert.match(state.sent[1].text, /Paired/);
  assert.equal(bot.ownerChat(), "4242");
  bot.stop();
});

test("pairing: the code works once, expires, and locks after 5 wrong tries", async () => {
  let t = 1_000_000;
  const fake = fakeTelegram();
  const bot = new TelegramBot({ token: "t", fetchImpl: fake.fetchImpl, pollSeconds: 0, now: () => t });
  await bot.start();
  const code = bot.beginPairing();
  t += 11 * 60_000;
  fake.state.updates.push(tgMsg(1, OWNER, `/pair ${code}`));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(bot.paired, false, "expired code must not pair");

  const code2 = bot.beginPairing();
  const wrong = code2 === "123456" ? "654321" : "123456";
  for (let i = 0; i < 5; i++) fake.state.updates.push(tgMsg(10 + i, OWNER, `/pair ${wrong}`));
  await waitFor(() => fake.state.sent.length >= 5);
  fake.state.updates.push(tgMsg(20, OWNER, `/pair ${code2}`));
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(bot.paired, false, "after 5 wrong tries even the right code is refused");
  bot.stop();
});

test("strangers, groups and bots get no reply and produce no events", async () => {
  const { bot, state } = await mkBot();
  updateSettings((s) => void (s.telegram = { ownerId: 4242 }));
  const events: any[] = [];
  bot.on("inbound", (e) => events.push(e));
  state.updates.push(tgMsg(1, { id: 999, first_name: "Eve", is_bot: false }, "lock the laptop"));
  state.updates.push({ update_id: 2, message: { message_id: 2, from: OWNER, chat: { id: -100, type: "group" }, date: Math.floor(Date.now() / 1000), text: "hi" } });
  state.updates.push(tgMsg(3, { id: 4242, first_name: "Bot", is_bot: true }, "hi"));
  state.updates.push(tgMsg(4, OWNER, "", { photo: [{}] }));
  state.updates.push(tgMsg(5, OWNER, "hello"));
  await waitFor(() => events.length === 1);
  assert.equal(events[0].text, "hello");
  assert.equal(state.sent.length, 0);
  bot.stop();
});

test("end to end: Telegram command runs the agent, approvals work, replies have no prefix", async () => {
  on();
  updateSettings((s) => void (s.telegram = { ownerId: 4242 }));
  const { bot, state } = await mkBot();
  const seen: string[] = [];
  let hooks: any;
  const agent: any = { send: async (t: string) => (seen.push(t), `did: ${t}`), callTool: async () => ({ ok: true, output: "x", images: [] }), reset() {} };
  const rc = new RemoteController({ transport: bot, queue: new RunQueue(), makeAgent: (h) => ((hooks = h), agent), log: () => {} });
  rc.attach();
  state.updates.push(tgMsg(1, OWNER, "check the weather"));
  await waitFor(() => state.sent.length === 1);
  assert.deepEqual(state.sent[0], { chat_id: 4242, text: "did: check the weather" });

  const p = hooks.confirm({ tool: "run_shell", summary: "rm -rf x" });
  await waitFor(() => state.sent.length === 2);
  assert.match(state.sent[1].text, /rm -rf x/);
  state.updates.push(tgMsg(2, OWNER, "yes"));
  assert.equal(await p, "yes");
  rc.detach();
  bot.stop();
});

test("Telegram messages from before the laptop was on are ignored, not executed late", async () => {
  on();
  updateSettings((s) => void (s.telegram = { ownerId: 4242 }));
  const { bot, state } = await mkBot();
  const seen: string[] = [];
  const agent: any = { send: async (t: string) => (seen.push(t), "ok"), callTool: async () => ({}), reset() {} };
  const rc = new RemoteController({ transport: bot, queue: new RunQueue(), makeAgent: () => agent, log: () => {} });
  rc.attach();
  const old = tgMsg(1, OWNER, "delete everything");
  old.message.date -= 3600;
  state.updates.push(old, tgMsg(2, OWNER, "fresh"));
  await waitFor(() => seen.length === 1);
  assert.deepEqual(seen, ["fresh"]);
  bot.stop();
});

test("unpairing takes effect immediately", async () => {
  on();
  updateSettings((s) => void (s.telegram = { ownerId: 4242 }));
  const { bot, state } = await mkBot();
  const seen: string[] = [];
  const agent: any = { send: async (t: string) => (seen.push(t), "ok"), callTool: async () => ({}), reset() {} };
  const rc = new RemoteController({ transport: bot, queue: new RunQueue(), makeAgent: () => agent, log: () => {} });
  rc.attach();
  bot.unpair();
  assert.equal(bot.ready, false);
  state.updates.push(tgMsg(1, OWNER, "hello"));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(seen, []);
  bot.stop();
});

test("long replies are split into Telegram-sized messages", async () => {
  updateSettings((s) => void (s.telegram = { ownerId: 4242 }));
  const { bot, state } = await mkBot();
  await bot.sendText("4242", "x".repeat(9000));
  assert.deepEqual(state.sent.map((m) => m.text.length), [4000, 4000, 1000]);
  bot.stop();
});

test("files: images go as photos, other files as documents", async () => {
  const { bot, state } = await mkBot();
  const dir = mkdtempSync(join(tmpdir(), "tg-"));
  writeFileSync(join(dir, "a.png"), "PNG");
  writeFileSync(join(dir, "b.pdf"), "PDF");
  await bot.sendFile("4242", join(dir, "a.png"), "screen");
  await bot.sendFile("4242", join(dir, "b.pdf"));
  assert.deepEqual(state.uploads.map((u) => [u.method, u.field, u.filename, u.caption]), [
    ["sendPhoto", "photo", "a.png", "screen"],
    ["sendDocument", "document", "b.pdf", null],
  ]);
  bot.stop();
});

test("voice notes arrive with a working downloader", async () => {
  updateSettings((s) => void (s.telegram = { ownerId: 4242 }));
  const { bot, state } = await mkBot();
  const events: any[] = [];
  bot.on("inbound", (e) => events.push(e));
  state.updates.push(tgMsg(1, OWNER, undefined as any, { text: undefined, voice: { file_id: "voice-1", duration: 3, mime_type: "audio/ogg", file_size: 7 } }));
  await waitFor(() => events.length === 1);
  const { buffer, mime } = await events[0].voice.download();
  assert.equal(mime, "audio/ogg");
  assert.equal(buffer.toString(), "OGGDATA");
  bot.stop();
});

test("a rejected token or a second poller stops the bot with a clear message", async () => {
  for (const [code, re] of [[401, /rejected the bot token/], [409, /Another program is already polling/]] as const) {
    const fake = fakeTelegram();
    const bot = new TelegramBot({ token: "t", fetchImpl: fake.fetchImpl, pollSeconds: 0 });
    await bot.start();
    const msgs: string[] = [];
    bot.on("fatal", (m) => msgs.push(m));
    fake.state.failWith = { status: code, code, description: "x" };
    await waitFor(() => msgs.length === 1);
    assert.match(msgs[0], re);
    assert.equal(bot.ready, false);
  }
});

test("Telegram needs remote control switched on, like WhatsApp", async () => {
  updateSettings((s) => void (s.telegram = { ownerId: 4242 }));
  const { bot, state } = await mkBot();
  const seen: string[] = [];
  const agent: any = { send: async (t: string) => (seen.push(t), "ok"), callTool: async () => ({}), reset() {} };
  const rc = new RemoteController({ transport: bot, queue: new RunQueue(), makeAgent: () => agent, log: () => {} });
  rc.attach();
  state.updates.push(tgMsg(1, OWNER, "hello"));
  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(seen, []);
  bot.stop();
});

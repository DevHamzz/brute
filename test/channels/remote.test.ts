import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { FakeWA, isolateHome, resetState, waitFor } from "../helpers.js";

const home = isolateHome();
const { RemoteController, PREFIX } = await import("../../src/channels/remote.js");
const { RunQueue } = await import("../../src/core/queue.js");
const { updateSettings, getSettings } = await import("../../src/config/settings.js");
const { dataDir } = await import("../../src/config/paths.js");
dataDir();
beforeEach(() => resetState(home));

/** A stand-in Agent: records what it was asked and can be told to block. */
function setup(opts: { approvalTimeoutMs?: number; sendImpl?: (t: string, signal: AbortSignal) => Promise<string> } = {}) {
  const wa = new FakeWA();
  const queue = new RunQueue();
  const calls: { tool: string }[] = [];
  const sent: string[] = [];
  let hooks: any;
  let now = Date.now();
  const agent: any = {
    send: async (t: string, { signal }: any) => (opts.sendImpl ? opts.sendImpl(t, signal) : `echo:${t}`),
    callTool: async (tool: string) => (calls.push({ tool }), { ok: true, output: `ran ${tool}`, images: [] }),
    reset: () => sent.push("reset"),
  };
  const rc = new RemoteController({
    wa: wa as any,
    queue,
    makeAgent: (h) => ((hooks = h), agent),
    log: () => {},
    now: () => now,
    approvalTimeoutMs: opts.approvalTimeoutMs,
  });
  rc.attach();
  return { wa, rc, queue, calls, sent, hooks: () => hooks, advance: (ms: number) => (now += ms) };
}
const on = () => updateSettings((s) => void (s.remote.enabled = true));
const texts = (wa: FakeWA) => wa.sent.map((s) => s.text);

test("off by default: nothing is processed", async () => {
  const { wa, rc } = setup();
  await rc.onInbound(wa.msg({ text: "hello" }));
  assert.equal(wa.sent.length, 0);
});

test("owner's self-chat command runs the agent and the reply is prefixed", async () => {
  on();
  const { wa, rc } = setup();
  await rc.onInbound(wa.msg({ text: "what's up" }));
  assert.equal(wa.lastText(), `${PREFIX}echo:what's up`);
});

test("works from the LID form of the owner's own chat too", async () => {
  on();
  const { wa, rc } = setup();
  await rc.onInbound(wa.msg({ text: "hi", jid: "99887766@lid" }));
  assert.equal(wa.lastText(), `${PREFIX}echo:hi`);
});

test("ignores: strangers, groups, someone else's message in the self chat, owner typing to others, echoes, empty", async () => {
  on();
  const { wa, rc } = setup();
  const other = "2349999999999@s.whatsapp.net";
  await rc.onInbound(wa.msg({ text: "do it", jid: other, fromMe: false })); // stranger
  await rc.onInbound(wa.msg({ text: "do it", jid: other, fromMe: true })); // owner chatting with someone else
  await rc.onInbound(wa.msg({ text: "do it", jid: "123-456@g.us", isGroup: true, fromMe: false }));
  await rc.onInbound(wa.msg({ text: "do it", fromMe: false })); // self chat but not from owner
  await rc.onInbound(wa.msg({ text: `${PREFIX}I replied` })); // BRUTE's own echo
  await rc.onInbound(wa.msg({ text: "   " }));
  assert.equal(wa.sent.length, 0);
});

test("allow-listed numbers may command; groups never, even if the number is listed", async () => {
  on();
  updateSettings((s) => void s.remote.allow.push("2349999999999"));
  const { wa, rc } = setup();
  const jid = "2349999999999@s.whatsapp.net";
  await rc.onInbound(wa.msg({ text: "hello", jid, fromMe: false }));
  assert.equal(wa.sent[0]?.jid, jid);
  await rc.onInbound(wa.msg({ text: "hello", jid: "2349999999999-1@g.us", isGroup: true, fromMe: false }));
  assert.equal(wa.sent.length, 1);
});

test("stale and duplicate messages are dropped", async () => {
  on();
  const { wa, rc } = setup();
  await rc.onInbound(wa.msg({ text: "old", ts: Math.floor(Date.now() / 1000) - 600 }));
  assert.equal(wa.sent.length, 0);
  const m = wa.msg({ text: "once" });
  await rc.onInbound(m);
  await rc.onInbound(m);
  assert.equal(wa.sent.length, 1);
});

test("rate limit: the 13th command in a minute is refused", async () => {
  on();
  const { wa, rc } = setup();
  for (let i = 0; i < 13; i++) await rc.onInbound(wa.msg({ text: `c${i}` }));
  assert.match(wa.lastText(), /Slow down/);
  assert.equal(wa.sent.length, 13);
});

test("approval: YES / NO / ALWAYS / timeout", async () => {
  on();
  const { wa, rc } = setup({ approvalTimeoutMs: 60 });
  const ask = () => rc.askOwner("delete everything", "BRUTE");
  let p = ask();
  assert.match(wa.lastText(), /delete everything/);
  await rc.onInbound(wa.msg({ text: "YES" }));
  assert.equal(await p, "yes");
  p = ask();
  await rc.onInbound(wa.msg({ text: "no" }));
  assert.equal(await p, "no");
  p = ask();
  await rc.onInbound(wa.msg({ text: "Always" }));
  assert.equal(await p, "always");
  p = ask();
  assert.equal(await p, "timeout");
  assert.match(wa.lastText(), /expired/);
});

test("approval can only be answered from the owner's own chat", async () => {
  on();
  updateSettings((s) => void s.remote.allow.push("2349999999999"));
  const { wa, rc } = setup({ approvalTimeoutMs: 80 });
  const p = rc.askOwner("x", "BRUTE");
  await rc.onInbound(wa.msg({ text: "yes", jid: "2349999999999@s.whatsapp.net", fromMe: false }));
  assert.equal(await p, "timeout");
});

test("any other reply to an approval request denies it and is then run as a new command", async () => {
  on();
  const { wa, rc } = setup();
  const p = rc.askOwner("x", "BRUTE");
  await rc.onInbound(wa.msg({ text: "actually, open notepad" }));
  assert.equal(await p, "no");
  assert.ok(texts(wa).some((t) => t.includes("echo:actually, open notepad")));
});

test("askOwner denies immediately when remote is off or WhatsApp is down", async () => {
  const { wa, rc } = setup();
  assert.equal(await rc.askOwner("x", "B"), "no"); // off
  on();
  wa.status = "closed";
  assert.equal(await rc.askOwner("x", "B"), "no");
  assert.equal(wa.sent.length, 0);
});

test("fast commands use agent.callTool (so permissions and audit apply)", async () => {
  on();
  const { wa, rc, calls } = setup();
  await rc.onInbound(wa.msg({ text: "/lock" }));
  assert.deepEqual(calls.map((c) => c.tool), ["lock_screen"]);
  assert.match(wa.lastText(), /locked/);
  await rc.onInbound(wa.msg({ text: "/jobs" }));
  await rc.onInbound(wa.msg({ text: "/status" }));
  await rc.onInbound(wa.msg({ text: "/screenshot" }));
  assert.deepEqual(calls.map((c) => c.tool), ["lock_screen", "list_jobs", "system_info", "screenshot_to_phone"]);
});

test("/help, unknown command, /audit, /clear", async () => {
  on();
  const { wa, rc, sent } = setup();
  await rc.onInbound(wa.msg({ text: "/help" }));
  assert.match(wa.lastText(), /\/lock/);
  await rc.onInbound(wa.msg({ text: "/nope" }));
  assert.match(wa.lastText(), /Unknown command/);
  await rc.onInbound(wa.msg({ text: "/audit" }));
  assert.match(wa.lastText(), /Nothing logged|\[/);
  await rc.onInbound(wa.msg({ text: "/clear" }));
  assert.deepEqual(sent, ["reset"]);
});

test("/off turns remote control off for good", async () => {
  on();
  const { wa, rc } = setup();
  await rc.onInbound(wa.msg({ text: "/off" }));
  assert.equal(getSettings().remote.enabled, false);
  await rc.onInbound(wa.msg({ text: "hello" }));
  assert.equal(wa.sent.length, 1); // only the /off confirmation
});

test("/off from an allow-listed number is refused", async () => {
  on();
  updateSettings((s) => void s.remote.allow.push("2349999999999"));
  const { wa, rc } = setup();
  await rc.onInbound(wa.msg({ text: "/off", jid: "2349999999999@s.whatsapp.net", fromMe: false }));
  assert.equal(getSettings().remote.enabled, true);
  assert.match(wa.lastText(), /Only the owner/);
});

test("/stop cancels a running request and denies a pending approval", async () => {
  on();
  const { wa, rc } = setup({ sendImpl: (_t, signal) => new Promise((res) => signal.addEventListener("abort", () => res("aborted"))) });
  const run = rc.onInbound(wa.msg({ text: "long task" }));
  await new Promise((r) => setTimeout(r, 20));
  await rc.onInbound(wa.msg({ text: "/stop" }));
  await run;
  assert.ok(texts(wa).some((t) => t.includes("Stopped.")));
});

test("agent errors are reported, not swallowed", async () => {
  on();
  const { wa, rc } = setup({ sendImpl: async () => { throw new Error("boom"); } });
  await rc.onInbound(wa.msg({ text: "x" }));
  assert.match(wa.lastText(), /Something went wrong: boom/);
});

test("the phone agent's confirm hook goes through askOwner; sendFile targets the chat that asked", async () => {
  on();
  const { wa, rc, hooks } = setup();
  await rc.onInbound(wa.msg({ text: "hi" }));
  const p = hooks().confirm({ tool: "run_shell", summary: "rm x" });
  await waitFor(() => texts(wa).some((t) => t.includes("rm x")));
  await rc.onInbound(wa.msg({ text: "yes" }));
  assert.equal(await p, "yes");
  await hooks().sendFile("/tmp/a.png", "cap");
  assert.deepEqual(wa.files[0], { jid: wa.self, path: "/tmp/a.png", caption: "cap" });
});

test("long replies are truncated", async () => {
  on();
  const { wa, rc } = setup({ sendImpl: async () => "x".repeat(10_000) });
  await rc.onInbound(wa.msg({ text: "big" }));
  assert.ok(wa.lastText().length < 4000);
  assert.match(wa.lastText(), /truncated/);
});

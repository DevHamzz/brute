import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import { FakeWA, isolateHome, resetState } from "../helpers.js";

const home = isolateHome();
const { RemoteController } = await import("../../src/channels/remote.js");
const { RunQueue } = await import("../../src/core/queue.js");
const { updateSettings, getSettings } = await import("../../src/config/settings.js");
const { synthesize } = await import("../../src/voice/tts.js");
beforeEach(() => resetState(home));
const on = () => updateSettings((s) => void (s.remote.enabled = true));

function setup(opts: { synth?: any; voiceReplies?: boolean } = {}) {
  if (opts.voiceReplies) updateSettings((s) => void (s.voiceReplies = true));
  const wa = new FakeWA();
  let cleaned = 0;
  const synthCalls: string[] = [];
  const synthesize =
    opts.synth ??
    (async (t: string) => {
      synthCalls.push(t);
      const dir = mkdtempSync(join(tmpdir(), "vr-"));
      const path = join(dir, "v.ogg");
      writeFileSync(path, "OggS");
      return { path, mime: "audio/ogg; codecs=opus", ptt: true, cleanup: () => void cleaned++ };
    });
  const agent: any = { send: async () => "It is sunny in Lagos.", callTool: async () => ({ ok: true, output: "", images: [] }), reset() {} };
  const rc = new RemoteController({ wa: wa as any, queue: new RunQueue(), makeAgent: () => agent, log: () => {}, transcribe: async () => "what is the weather", synthesize });
  rc.attach();
  const voice = () => wa.msg({ text: "", voice: { download: async () => ({ buffer: Buffer.from("OggS"), mime: "audio/ogg" }) } } as any);
  return { wa, rc, voice, synthCalls, cleaned: () => cleaned };
}

test("voice reply: off by default; on, a voice note is answered with text AND a voice note, and temp files are cleaned", async () => {
  on();
  let s = setup();
  await s.rc.onInbound(s.voice());
  assert.equal(s.wa.voices.length, 0);

  s = setup({ voiceReplies: true });
  await s.rc.onInbound(s.voice());
  assert.match(s.wa.sent.map((x) => x.text).join("\n"), /It is sunny in Lagos/);
  assert.equal(s.wa.voices.length, 1);
  assert.equal(s.wa.voices[0].ptt, true);
  assert.deepEqual(s.synthCalls, ["It is sunny in Lagos."]);
  assert.equal(s.cleaned(), 1);
});

test("typed messages never get voice replies, even when it is on", async () => {
  on();
  const s = setup({ voiceReplies: true });
  await s.rc.onInbound(s.wa.msg({ text: "what is the weather" }));
  assert.equal(s.wa.voices.length, 0);
});

test("a failing speech engine never loses the text answer", async () => {
  on();
  const s = setup({ voiceReplies: true, synth: async () => { throw new Error("no voice"); } });
  await s.rc.onInbound(s.voice());
  assert.match(s.wa.sent.map((x) => x.text).join("\n"), /It is sunny in Lagos/);
  const none = setup({ voiceReplies: true, synth: async () => null });
  await none.rc.onInbound(none.voice());
  assert.equal(none.wa.voices.length, 0);
});

test("/voice on|off is owner-only and reports whether voice is possible", async () => {
  on();
  const s = setup();
  await s.rc.onInbound(s.wa.msg({ text: "/voice" }));
  assert.match(s.wa.lastText(), /Voice replies are off/);
  await s.rc.onInbound(s.wa.msg({ text: "/voice on" }));
  assert.equal(getSettings().voiceReplies, true);
  await s.rc.onInbound(s.wa.msg({ text: "/voice off" }));
  assert.equal(getSettings().voiceReplies, false);

  const wa = new FakeWA();
  const rc = new RemoteController({ wa: wa as any, queue: new RunQueue(), makeAgent: () => ({}) as any, log: () => {} });
  rc.attach();
  await rc.onInbound(wa.msg({ text: "/voice on" }));
  assert.match(wa.lastText(), /can't send voice notes/);
  assert.equal(getSettings().voiceReplies, false);
});

// ---- tts ----

test("synthesize: with ffmpeg the result is an Opus voice note; without it a WAV file; no engine = null", async () => {
  const ok = (code = 0) => ({ code, stdout: "", stderr: "" });
  const make = (haveFfmpeg: boolean) => ({
    platform: "linux" as const,
    run: async (file: string, args: string[]) => {
      if (file === "espeak-ng") writeFileSync(args[1], "RIFFwav");
      if (file === "ffmpeg") {
        if (!haveFfmpeg) throw new Error("ENOENT");
        writeFileSync(args[args.length - 1], "OggS");
      }
      return ok();
    },
  });
  const a = (await synthesize("Hello **world** see https://x.y", make(true)))!;
  assert.deepEqual([a.mime, a.ptt], ["audio/ogg; codecs=opus", true]);
  assert.ok(a.path.endsWith(".ogg") && existsSync(a.path));
  a.cleanup();
  assert.ok(!existsSync(a.path));

  const b = (await synthesize("Hello", make(false)))!;
  assert.deepEqual([b.mime, b.ptt], ["audio/wav", false]);
  b.cleanup();

  assert.equal(await synthesize("Hello", { platform: "linux", run: async () => ok(1) }), null);
  assert.equal(await synthesize("   ", make(true)), null);
});

test("synthesize on Windows uses SAPI and passes the text through the environment, not the script", async () => {
  let script = "";
  let env: Record<string, string> = {};
  const v = await synthesize("It's 5 o'clock; $(whoami)", {
    platform: "win32",
    runPs: async (s, e) => {
      script = s;
      env = e;
      writeFileSync(e.BRUTE_OUT, "RIFFwav");
      return { code: 0, stdout: "", stderr: "" };
    },
    run: async () => ({ code: 1, stdout: "", stderr: "" }), // no ffmpeg
  });
  assert.match(script, /SetOutputToWaveFile\(\$env:BRUTE_OUT\)/);
  assert.ok(!script.includes("whoami"), "text never lands inside the script");
  assert.match(env.BRUTE_TEXT, /whoami/);
  assert.equal(v?.mime, "audio/wav");
  v?.cleanup();
});

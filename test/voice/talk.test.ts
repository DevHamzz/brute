import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { isolateHome } from "../helpers.js";

isolateHome();
const { Vad, wavFromPcm, parseDshowAudioDevices, micInputArgs, recordUtterance, RATE } = await import("../../src/voice/mic.js");
const { TalkSession, isStopPhrase, isNoise } = await import("../../src/voice/talk.js");

/** ms of 16 kHz mono PCM: a loud tone (speech) or faint noise (room). */
const pcm = (ms: number, kind: "tone" | "quiet") => {
  const n = Math.floor((RATE * ms) / 1000);
  const b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(kind === "tone" ? Math.round(9000 * Math.sin(i / 6)) : Math.round((Math.random() - 0.5) * 60), i * 2);
  return b;
};

test("WAV header is valid for the PCM it wraps", () => {
  const w = wavFromPcm(Buffer.alloc(3200), 16000);
  assert.equal(w.toString("ascii", 0, 4), "RIFF");
  assert.equal(w.toString("ascii", 8, 12), "WAVE");
  assert.equal(w.readUInt32LE(24), 16000);
  assert.equal(w.readUInt16LE(22), 1);
  assert.equal(w.readUInt32LE(40), 3200);
  assert.equal(w.length, 44 + 3200);
});

test("VAD: ends a sentence after a pause, keeps the start of the first word, ignores a click", () => {
  const v = new Vad();
  let r = v.feed(Buffer.concat([pcm(500, "quiet"), pcm(1200, "tone"), pcm(1200, "quiet")]));
  assert.equal(r?.kind, "speech");
  if (r?.kind === "speech") {
    assert.ok(r.pcm.length > RATE * 2 * 1.2, "contains the speech");
    assert.ok(r.pcm.length < RATE * 2 * 3, "does not drag along seconds of silence");
  }
  const click = new Vad();
  r = click.feed(Buffer.concat([pcm(500, "quiet"), pcm(90, "tone"), pcm(1500, "quiet")]));
  assert.equal(r?.kind, "silence");
});

test("VAD: gives up when nobody speaks, and stops a monologue at the maximum", () => {
  assert.equal(new Vad({ waitMs: 1000 }).feed(pcm(1500, "quiet"))?.kind, "silence");
  const long = new Vad({ maxSpeechMs: 1000 }).feed(Buffer.concat([pcm(400, "quiet"), pcm(3000, "tone")]));
  assert.equal(long?.kind, "speech");
});

test("VAD copes with audio arriving in odd-sized chunks", () => {
  const v = new Vad();
  const all = Buffer.concat([pcm(500, "quiet"), pcm(1000, "tone"), pcm(1200, "quiet")]);
  let r;
  for (let i = 0; i < all.length && !r; i += 997) r = v.feed(all.subarray(i, i + 997));
  assert.equal(r?.kind, "speech");
});

test("ffmpeg device list: new and old formats", () => {
  const newer = `[dshow @ 0000] "Integrated Camera" (video)\n[dshow @ 0000] "Microphone (Realtek(R) Audio)" (audio)\n[dshow @ 0000]   Alternative name "@device_cm_{33D9}"\n[dshow @ 0000] "Stereo Mix (Realtek(R) Audio)" (audio)`;
  assert.deepEqual(parseDshowAudioDevices(newer), ["Microphone (Realtek(R) Audio)", "Stereo Mix (Realtek(R) Audio)"]);
  const older = `[dshow @ 0] DirectShow video devices\n[dshow @ 0]  "Cam"\n[dshow @ 0] DirectShow audio devices\n[dshow @ 0]  "Mic Array"\n[dshow @ 0]     Alternative name "@device_cm_{1}"`;
  assert.deepEqual(parseDshowAudioDevices(older), ["Mic Array"]);
  assert.deepEqual(parseDshowAudioDevices("nothing"), []);
});

test("microphone arguments per platform; BRUTE_MIC overrides; no device is a clear error", async () => {
  assert.deepEqual(await micInputArgs({ platform: "win32", listDevices: async () => `"My Mic" (audio)` }), ["-f", "dshow", "-i", "audio=My Mic"]);
  await assert.rejects(micInputArgs({ platform: "win32", listDevices: async () => "none" }), /No microphone found/);
  assert.deepEqual(await micInputArgs({ platform: "linux" }), ["-f", "pulse", "-i", "default"]);
  assert.deepEqual(await micInputArgs({ platform: "darwin" }), ["-f", "avfoundation", "-i", ":0"]);
  process.env.BRUTE_MIC = "Headset";
  try {
    assert.deepEqual(await micInputArgs({ platform: "win32" }), ["-f", "dshow", "-i", "audio=Headset"]);
  } finally {
    delete process.env.BRUTE_MIC;
  }
});

function fakeFfmpeg(chunks: Buffer[], opts: { closeCode?: number; stderr?: string; error?: any } = {}) {
  let killed = false;
  const p: any = new EventEmitter();
  p.stdout = new PassThrough();
  p.stderr = new PassThrough();
  p.kill = () => ((killed = true), p.stdout.destroy(), true);
  setImmediate(() => {
    if (opts.error) return p.emit("error", opts.error);
    for (const c of chunks) p.stdout.write(c);
    if (opts.stderr) p.stderr.write(opts.stderr);
    if (opts.closeCode !== undefined) p.emit("close", opts.closeCode);
  });
  return { p, killed: () => killed };
}

test("recordUtterance returns a WAV of one sentence and stops ffmpeg", async () => {
  const f = fakeFfmpeg([pcm(500, "quiet"), pcm(1000, "tone"), pcm(1200, "quiet")]);
  const wav = await recordUtterance({ platform: "linux", spawn: () => f.p });
  assert.ok(wav && wav.toString("ascii", 0, 4) === "RIFF");
  assert.ok(f.killed(), "the microphone is closed as soon as the sentence ends");
});

test("recordUtterance: missing ffmpeg and device errors are explained; abort returns null", async () => {
  await assert.rejects(recordUtterance({ platform: "linux", spawn: () => fakeFfmpeg([], { error: Object.assign(new Error("x"), { code: "ENOENT" }) }).p }), /ffmpeg isn't installed.*winget install Gyan.FFmpeg/);
  await assert.rejects(recordUtterance({ platform: "linux", spawn: () => fakeFfmpeg([], { closeCode: 1, stderr: "Could not open input\n" }).p }), /Microphone error: Could not open input/);
  const ctl = new AbortController();
  const f = fakeFfmpeg([]);
  const p = recordUtterance({ platform: "linux", spawn: () => f.p, signal: ctl.signal });
  ctl.abort();
  assert.equal(await p, null);
  assert.ok(f.killed());
});

// ---- conversation loop ----

test("stop phrases and noise words", () => {
  for (const t of ["stop listening", "Stop.", "stop voice mode", "bye", "Goodbye Brute", "brute, stop listening", "turn off voice mode"]) assert.ok(isStopPhrase(t), t);
  for (const t of ["stop the music player app", "please stop deleting my files", "what's the weather"]) assert.ok(!isStopPhrase(t), t);
  for (const t of ["you", "Thank you.", "...", "um", ""]) assert.ok(isNoise(t), t);
  assert.ok(!isNoise("open notepad"));
});

function session(script: (string | null | Error)[], over: any = {}) {
  const log: string[] = [];
  const state: string[] = [];
  let i = 0;
  let speaking = false;
  let overlap = false;
  const s: any = new TalkSession({
    record: async (signal: AbortSignal) => {
      if (speaking) overlap = true; // the mic must never be open while BRUTE talks
      const next = script[i++];
      if (next === undefined) {
        s.stop();
        return null;
      }
      if (next instanceof Error) throw next;
      return next === null ? null : Buffer.from(next);
    },
    transcribe: async (w: Buffer) => w.toString(),
    ask: async (t: string) => (log.push("ask:" + t), "Sure, " + t),
    speak: async (t: string) => {
      speaking = true;
      await new Promise((r) => setTimeout(r, 5));
      log.push("say:" + t);
      speaking = false;
    },
    onState: (st: string, d?: string) => state.push(d ? `${st}:${d}` : st),
    onHeard: (t: string) => log.push("heard:" + t),
    ...over,
  });
  return { s, log, state, overlap: () => overlap };
}

test("conversation: hear, answer, speak, listen again; the mic is closed while speaking", async () => {
  const t = session(["open notepad", null, "what time is it"]);
  await t.s.run();
  assert.deepEqual(t.log, ["heard:open notepad", "ask:open notepad", "say:Sure, open notepad", "heard:what time is it", "ask:what time is it", "say:Sure, what time is it"]);
  assert.equal(t.overlap(), false);
  assert.equal(t.state.at(-1), "stopped");
  assert.ok(t.state.includes("speaking") && t.state.includes("thinking") && t.state.includes("listening"));
});

test("saying stop ends the session politely and never reaches the agent", async () => {
  const t = session(["stop listening", "never reached"]);
  await t.s.run();
  assert.deepEqual(t.log, ["heard:stop listening", "say:Okay, I've stopped listening."]);
});

test("silence-hallucinations like 'you' are ignored", async () => {
  const t = session(["you", "Thank you.", "real request"]);
  await t.s.run();
  assert.deepEqual(t.log.filter((x) => x.startsWith("ask:")), ["ask:real request"]);
});

test("a microphone failure ends voice mode with the reason; transcription hiccups don't, three in a row do", async () => {
  let t = session([new Error("No microphone found.")]);
  await t.s.run();
  assert.ok(t.state.some((x: string) => x === "stopped:No microphone found."));

  let n = 0;
  t = session(["a", "b", "c", "d"], { transcribe: async () => { n++; throw new Error("429"); } });
  await t.s.run();
  assert.equal(n, 3);
  assert.ok(t.state.some((x: string) => /stopped:Can't understand audio right now: 429/.test(x)));

  let k = 0;
  t = session(["a", "hello"], { transcribe: async (w: Buffer) => { if (k++ === 0) throw new Error("blip"); return w.toString(); } });
  await t.s.run();
  assert.ok(t.log.includes("ask:hello"), "recovered after one failure");
});

test("an agent error is spoken instead of killing the conversation; stop() ends it from outside", async () => {
  const t = session(["do something", "again"], { ask: async (x: string) => { if (x === "do something") throw new Error("boom"); return "ok"; } });
  await t.s.run();
  assert.ok(t.log.includes("say:Something went wrong: boom"));
  assert.ok(t.log.includes("say:ok"));

  const u = session([]);
  const run = u.s.run();
  u.s.stop();
  await run;
  assert.equal(u.s.running, false);
});

import { spawn as nodeSpawn, type ChildProcess } from "node:child_process";
import { exec } from "../tools/exec.js";

export const RATE = 16000;

/** Wrap raw 16-bit mono PCM in a WAV header so speech-to-text services accept it. */
export function wavFromPcm(pcm: Buffer, rate = RATE): Buffer {
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20); // PCM
  h.writeUInt16LE(1, 22); // mono
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([h, pcm]);
}

const rms = (buf: Buffer, from: number, to: number): number => {
  let sum = 0;
  let n = 0;
  for (let i = from; i + 1 < to; i += 2) {
    const s = buf.readInt16LE(i);
    sum += s * s;
    n++;
  }
  return n ? Math.sqrt(sum / n) : 0;
};

export interface VadOptions {
  /** Silence after speech that ends the sentence. */
  endSilenceMs?: number;
  /** Speech shorter than this is a cough or a click, not a sentence. */
  minSpeechMs?: number;
  /** Give up on one sentence after this long. */
  maxSpeechMs?: number;
  /** How long the microphone may stay quiet before the caller is told nobody spoke. */
  waitMs?: number;
}

export type VadResult = { kind: "speech"; pcm: Buffer } | { kind: "silence" };

/**
 * Energy-based voice activity detection on 16 kHz mono PCM. The first 300 ms set the room's noise floor, speech is
 * anything clearly above it, and a sentence ends after a short pause. No audio is kept except the sentence itself.
 */
export class Vad {
  private o: Required<VadOptions>;
  private frame = Math.floor(RATE * 0.03) * 2; // 30 ms in bytes
  private pending = Buffer.alloc(0);
  private chunks: Buffer[] = [];
  private floor = 0;
  private calibFrames = 0;
  private heard = 0; // ms of speech frames
  private quiet = 0; // ms of silence since last speech
  private total = 0;
  private started = false;
  private preroll: Buffer[] = [];
  result?: VadResult;

  constructor(o: VadOptions = {}) {
    this.o = { endSilenceMs: o.endSilenceMs ?? 900, minSpeechMs: o.minSpeechMs ?? 300, maxSpeechMs: o.maxSpeechMs ?? 30_000, waitMs: o.waitMs ?? 20_000 };
  }

  /** Feed PCM; returns a result once the sentence is complete (or nobody spoke in time). */
  feed(data: Buffer): VadResult | undefined {
    if (this.result) return this.result;
    this.pending = Buffer.concat([this.pending, data]);
    while (this.pending.length >= this.frame && !this.result) {
      const f = this.pending.subarray(0, this.frame);
      this.pending = this.pending.subarray(this.frame);
      this.onFrame(Buffer.from(f));
    }
    return this.result;
  }

  private onFrame(f: Buffer) {
    this.total += 30;
    const level = rms(f, 0, f.length);
    if (this.calibFrames < 10) {
      this.floor = (this.floor * this.calibFrames + level) / (this.calibFrames + 1);
      this.calibFrames++;
      this.keepPreroll(f);
      return;
    }
    const speaking = level > Math.max(this.floor * 3, 450);
    if (!this.started) {
      if (speaking) {
        this.started = true;
        this.chunks = [...this.preroll, f]; // keep the beginning of the first word
        this.heard = 30;
        this.quiet = 0;
      } else {
        this.keepPreroll(f);
        if (this.total >= this.o.waitMs) this.result = { kind: "silence" };
      }
      return;
    }
    this.chunks.push(f);
    if (speaking) {
      this.heard += 30;
      this.quiet = 0;
    } else this.quiet += 30;
    const spoken = this.chunks.length * 30;
    if (this.quiet >= this.o.endSilenceMs || spoken >= this.o.maxSpeechMs) {
      this.result = this.heard >= this.o.minSpeechMs ? { kind: "speech", pcm: Buffer.concat(this.chunks) } : { kind: "silence" };
    }
  }

  private keepPreroll(f: Buffer) {
    this.preroll.push(f);
    if (this.preroll.length > 8) this.preroll.shift(); // 240 ms
  }
}

/** Pull the audio input device names out of `ffmpeg -list_devices true -f dshow -i dummy` (old and new formats). */
export function parseDshowAudioDevices(stderr: string): string[] {
  const names: string[] = [];
  let inAudio = false;
  for (const line of stderr.split(/\r?\n/)) {
    const tagged = /"([^"]+)"\s+\(audio\)/.exec(line);
    if (tagged) {
      names.push(tagged[1]);
      continue;
    }
    if (/DirectShow audio devices/i.test(line)) inAudio = true;
    else if (/DirectShow video devices/i.test(line)) inAudio = false;
    else if (inAudio && !/Alternative name/i.test(line)) {
      const m = /"([^"]+)"/.exec(line);
      if (m) names.push(m[1]);
    }
  }
  return [...new Set(names)];
}

export interface MicDeps {
  spawn?: (cmd: string, args: string[]) => ChildProcess;
  listDevices?: () => Promise<string>;
  platform?: NodeJS.Platform;
}

/** ffmpeg input arguments for this computer's default microphone (BRUTE_MIC picks a specific device name). */
export async function micInputArgs(d: MicDeps = {}): Promise<string[]> {
  const platform = d.platform ?? process.platform;
  const forced = process.env.BRUTE_MIC?.trim();
  if (platform === "win32") {
    let name = forced;
    if (!name) {
      const out = await (d.listDevices ?? (async () => (await exec("ffmpeg", ["-hide_banner", "-list_devices", "true", "-f", "dshow", "-i", "dummy"], { timeout: 15_000 })).stderr))();
      name = parseDshowAudioDevices(out)[0];
      if (!name) throw new Error("No microphone found. Plug one in, or set BRUTE_MIC to its name (run: ffmpeg -list_devices true -f dshow -i dummy).");
    }
    return ["-f", "dshow", "-i", `audio=${name}`];
  }
  if (platform === "darwin") return ["-f", "avfoundation", "-i", forced ? `:${forced}` : ":0"];
  return ["-f", "pulse", "-i", forced || "default"];
}

/**
 * Listen on the microphone until one sentence has been spoken. Returns WAV audio, or null if nobody spoke.
 * The microphone is only open while this runs, and nothing is written to disk.
 */
export async function recordUtterance(opts: { signal?: AbortSignal; vad?: VadOptions } & MicDeps = {}): Promise<Buffer | null> {
  const input = await micInputArgs(opts);
  const args = ["-hide_banner", "-loglevel", "error", ...input, "-ac", "1", "-ar", String(RATE), "-f", "s16le", "-"];
  const proc = (opts.spawn ?? ((c, a) => nodeSpawn(c, a, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true })))("ffmpeg", args);
  const vad = new Vad(opts.vad);
  return new Promise<Buffer | null>((resolve, reject) => {
    let done = false;
    let err = "";
    const finish = (fn: () => void) => {
      if (done) return;
      done = true;
      opts.signal?.removeEventListener("abort", onAbort);
      try {
        proc.kill();
      } catch {
        /* already gone */
      }
      fn();
    };
    const onAbort = () => finish(() => resolve(null));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    if (opts.signal?.aborted) return onAbort();
    proc.stderr?.on("data", (c: Buffer) => (err += c.toString()));
    proc.stdout?.on("data", (c: Buffer) => {
      const r = vad.feed(c);
      if (r) finish(() => resolve(r.kind === "speech" ? wavFromPcm(r.pcm) : null));
    });
    proc.on("error", (e: any) => finish(() => reject(new Error(e.code === "ENOENT" ? "ffmpeg isn't installed. Install it (Windows: winget install Gyan.FFmpeg) and open a new terminal." : e.message))));
    proc.on("close", (code) => finish(() => (code ? reject(new Error(`Microphone error: ${err.trim().split("\n").pop() || `ffmpeg exited with ${code}`}`)) : resolve(null))));
  });
}

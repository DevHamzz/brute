import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { speakable } from "./speak.js";
import { exec, isMac, isWin, ps, type ExecResult } from "../tools/exec.js";

export interface VoiceFile {
  path: string;
  mime: string;
  /** True for Opus in an Ogg file: chat apps show it as a real voice note. Otherwise it is a plain audio file. */
  ptt: boolean;
  /** Delete the temp files when done. */
  cleanup: () => void;
}

export interface TtsDeps {
  run?: (file: string, args: string[], env?: Record<string, string>) => Promise<ExecResult>;
  runPs?: (script: string, env: Record<string, string>) => Promise<ExecResult>;
  platform?: NodeJS.Platform;
}

/**
 * Turn text into an audio file using the computer's own voice (Windows SAPI, espeak-ng, macOS say). If ffmpeg is
 * installed the file is converted to Opus so phones show it as a proper voice note; without ffmpeg Windows and Linux
 * still send a WAV file, macOS can't (its format isn't playable on phones) and returns null.
 * BRUTE_FAKE_TTS=1 writes a tiny placeholder for tests.
 */
export async function synthesize(text: string, d: TtsDeps = {}): Promise<VoiceFile | null> {
  const t = speakable(text);
  if (!t) return null;
  const platform = d.platform ?? process.platform;
  const run = d.run ?? ((f, a, env) => exec(f, a, { env, timeout: 120_000 }));
  const runPs = d.runPs ?? ((s, env) => ps(s, env, 120_000));
  const dir = mkdtempSync(join(tmpdir(), "brute-tts-"));
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  try {
    let raw: string;
    if (platform === "win32") {
      raw = join(dir, "say.wav");
      const r = await runPs("Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SetOutputToWaveFile($env:BRUTE_OUT); $s.Speak($env:BRUTE_TEXT); $s.Dispose()", { BRUTE_TEXT: t, BRUTE_OUT: raw });
      if (r.code !== 0) throw new Error("no voice");
    } else if (platform === "darwin") {
      raw = join(dir, "say.aiff");
      const r = await run("say", ["-o", raw, t]);
      if (r.code !== 0) throw new Error("no voice");
    } else {
      raw = join(dir, "say.wav");
      let ok = false;
      for (const cmd of ["espeak-ng", "espeak"]) if (!ok) ok = (await run(cmd, ["-w", raw, t])).code === 0;
      if (!ok) throw new Error("no voice");
    }
    if (!existsSync(raw)) throw new Error("no audio was produced");

    const ogg = join(dir, "voice.ogg");
    const conv = await run("ffmpeg", ["-y", "-loglevel", "error", "-i", raw, "-c:a", "libopus", "-b:a", "24k", "-ar", "16000", "-ac", "1", ogg]).catch(() => ({ code: 1 }) as ExecResult);
    if (conv.code === 0 && existsSync(ogg)) return { path: ogg, mime: "audio/ogg; codecs=opus", ptt: true, cleanup };
    if (platform === "darwin") throw new Error("ffmpeg is needed to make voice notes on macOS");
    return { path: raw, mime: "audio/wav", ptt: false, cleanup };
  } catch (e) {
    cleanup();
    if (process.env.BRUTE_DEBUG) console.error("tts:", (e as Error).message);
    return null;
  }
}

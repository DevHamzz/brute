import { exec, isMac, isWin, ps } from "../tools/exec.js";

/** Strip things that sound awful when read aloud, and cap the length. */
export function speakable(text: string, max = 600): string {
  const t = text
    .replace(/```[\s\S]*?```/g, " code omitted. ")
    .replace(/https?:\/\/\S+/g, " link ")
    .replace(/[*_`#>|~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > max ? `${t.slice(0, max).replace(/\s\S*$/, "")}…` : t;
}

/** Read text aloud on this computer (Windows SAPI, macOS `say`, Linux espeak). Best effort; resolves false if unavailable. */
export async function speak(text: string): Promise<boolean> {
  const t = speakable(text);
  if (!t) return false;
  if (process.env.BRUTE_FAKE_SPEAK !== undefined) {
    process.env.BRUTE_FAKE_SPEAK = t;
    return true;
  }
  if (isWin) {
    const r = await ps("Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak($env:BRUTE_TEXT)", { BRUTE_TEXT: t }, 120_000);
    return r.code === 0;
  }
  if (isMac) return (await exec("say", [t], { timeout: 120_000 })).code === 0;
  for (const cmd of ["espeak-ng", "espeak", "spd-say"]) if ((await exec(cmd, [t], { timeout: 120_000 })).code === 0) return true;
  return false;
}

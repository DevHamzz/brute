import { exec, fmt, isMac, isWin, ps } from "../tools/exec.js";

/** Read the clipboard text on Windows, macOS or Linux (wl-paste / xclip / xsel). BRUTE_FAKE_CLIPBOARD overrides it for tests. */
export async function readClipboard(): Promise<string> {
  if (process.env.BRUTE_FAKE_CLIPBOARD !== undefined) return process.env.BRUTE_FAKE_CLIPBOARD;
  if (isWin) return fmt(await ps("Get-Clipboard -Raw")).replace(/\r\n/g, "\n");
  if (isMac) return (await exec("pbpaste", [])).stdout;
  for (const [cmd, args] of [
    ["wl-paste", ["--no-newline"]],
    ["xclip", ["-selection", "clipboard", "-o"]],
    ["xsel", ["--clipboard", "--output"]],
  ] as [string, string[]][]) {
    const r = await exec(cmd, args, { timeout: 4000 });
    if (r.code === 0) return r.stdout;
  }
  throw new Error("No clipboard tool found (install wl-clipboard, xclip or xsel).");
}

export async function writeClipboard(text: string): Promise<void> {
  if (process.env.BRUTE_FAKE_CLIPBOARD !== undefined) {
    process.env.BRUTE_FAKE_CLIPBOARD = text;
    return;
  }
  if (isWin) {
    const r = await ps("Set-Clipboard -Value $env:BRUTE_TEXT", { BRUTE_TEXT: text });
    if (r.code !== 0) throw new Error(fmt(r));
    return;
  }
  if (isMac) {
    // pbcopy reads stdin; pass the text through the environment and printf to avoid shell quoting problems.
    const r = await exec("sh", ["-c", 'printf %s "$BRUTE_TEXT" | pbcopy'], { env: { BRUTE_TEXT: text } });
    if (r.code !== 0) throw new Error(r.stderr);
    return;
  }
  for (const sh of ['printf %s "$BRUTE_TEXT" | wl-copy', 'printf %s "$BRUTE_TEXT" | xclip -selection clipboard', 'printf %s "$BRUTE_TEXT" | xsel --clipboard --input']) {
    const r = await exec("sh", ["-c", sh], { env: { BRUTE_TEXT: text }, timeout: 4000 });
    if (r.code === 0) return;
  }
  throw new Error("No clipboard tool found (install wl-clipboard, xclip or xsel).");
}

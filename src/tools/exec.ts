import { execFile } from "node:child_process";

export const isWin = process.platform === "win32";
export const isMac = process.platform === "darwin";

export interface ExecResult {
  stdout: string;
  stderr: string;
  code: number;
}

export function exec(
  file: string,
  args: string[],
  opts: { env?: Record<string, string>; timeout?: number; cwd?: string } = {},
): Promise<ExecResult> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        env: { ...process.env, ...opts.env },
        timeout: opts.timeout ?? 30_000,
        maxBuffer: 5 * 1024 * 1024,
        windowsHide: true,
        cwd: opts.cwd,
      },
      (err, stdout, stderr) => {
        const code = err ? (typeof (err as any).code === "number" ? (err as any).code : 1) : 0;
        const errText = String(stderr) || (err ? err.message : "");
        resolve({ stdout: String(stdout), stderr: errText, code });
      },
    );
  });
}

/** Run a PowerShell script. Uses -EncodedCommand so quotes never get mangled. */
export function ps(script: string, env?: Record<string, string>, timeout?: number): Promise<ExecResult> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  return exec(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
    { env, timeout },
  );
}

export function fmt(r: ExecResult): string {
  const parts = [
    r.stdout.trim(),
    r.stderr.trim() ? `[stderr] ${r.stderr.trim()}` : "",
    r.code !== 0 ? `[exit ${r.code}]` : "",
  ].filter(Boolean);
  return parts.join("\n") || "(no output)";
}

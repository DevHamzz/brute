import os from "node:os";
import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { exec, fmt, isMac, isWin, ps } from "./exec.js";
import { num, str, type Tool } from "./types.js";

const unsupported = (what: string) => `${what} is only implemented for Windows right now (this is ${process.platform}).`;

async function pressKeys(code: number, times: number): Promise<void> {
  await ps(
    `$w = New-Object -ComObject WScript.Shell; 1..${Math.max(1, Math.floor(times))} | ForEach-Object { $w.SendKeys([char]${code}) }`,
  );
}

export const systemTools: Tool[] = [
  {
    name: "lock_screen",
    description: "Lock the computer screen immediately.",
    parameters: { type: "object", properties: {} },
    async run() {
      if (isWin) await exec("rundll32.exe", ["user32.dll,LockWorkStation"]);
      else if (isMac) await exec("pmset", ["displaysleepnow"]);
      else await exec("loginctl", ["lock-session"]);
      return "Screen locked.";
    },
  },
  {
    name: "sleep_computer",
    description: "Put the computer to sleep.",
    parameters: { type: "object", properties: {} },
    dangerous: true,
    describe: () => "Put the computer to SLEEP now",
    async run() {
      if (!isWin) return unsupported("sleep_computer");
      await exec("rundll32.exe", ["powrprof.dll,SetSuspendState", "0,1,0"]);
      return "Going to sleep.";
    },
  },
  {
    name: "shutdown_computer",
    description: "Shut down or restart the computer after a delay in seconds (default 30). Can be cancelled with cancel_shutdown.",
    parameters: {
      type: "object",
      properties: {
        restart: { type: "boolean", description: "true to restart instead of shut down" },
        delay_seconds: { type: "number", description: "Seconds before it happens (default 30)" },
      },
    },
    dangerous: true,
    describe: (a) =>
      `${a?.restart ? "RESTART" : "SHUT DOWN"} the computer in ${num(a, "delay_seconds", 30)}s`,
    async run(a) {
      if (!isWin) return unsupported("shutdown_computer");
      const delay = Math.max(0, Math.floor(num(a, "delay_seconds", 30)));
      const r = await exec("shutdown", [a?.restart ? "/r" : "/s", "/t", String(delay)]);
      return r.code === 0 ? `Scheduled in ${delay}s. Use cancel_shutdown to abort.` : fmt(r);
    },
  },
  {
    name: "cancel_shutdown",
    description: "Cancel a pending shutdown or restart.",
    parameters: { type: "object", properties: {} },
    async run() {
      if (!isWin) return unsupported("cancel_shutdown");
      return fmt(await exec("shutdown", ["/a"]));
    },
  },
  {
    name: "open_app",
    description:
      "Open an application, file, folder or URL. Examples: 'notepad', 'chrome', 'calc', 'https://youtube.com', 'C:\\\\Users\\\\me\\\\Documents'.",
    parameters: {
      type: "object",
      properties: { target: { type: "string", description: "App name, file path, folder path or URL" } },
      required: ["target"],
    },
    async run(a) {
      const target = str(a, "target");
      if (isWin) {
        const r = await ps("Start-Process -FilePath $env:BRUTE_TARGET", { BRUTE_TARGET: target });
        return r.code === 0 ? `Opened ${target}.` : `Could not open "${target}". ${fmt(r)}`;
      }
      const r = isMac ? await exec("open", [target]) : await exec("xdg-open", [target]);
      return r.code === 0 ? `Opened ${target}.` : fmt(r);
    },
  },
  {
    name: "set_volume",
    description: "Set the system volume from 0 to 100 (approximate, uses media keys).",
    parameters: {
      type: "object",
      properties: { level: { type: "number", description: "0-100" } },
      required: ["level"],
    },
    async run(a) {
      if (!isWin) return unsupported("set_volume");
      const level = Math.min(100, Math.max(0, Math.round(num(a, "level", 50))));
      await pressKeys(174, 50); // all the way down
      if (level > 0) await pressKeys(175, Math.round(level / 2)); // each press is ~2%
      return `Volume set to about ${level}%.`;
    },
  },
  {
    name: "mute_toggle",
    description: "Toggle system mute.",
    parameters: { type: "object", properties: {} },
    async run() {
      if (!isWin) return unsupported("mute_toggle");
      await pressKeys(173, 1);
      return "Mute toggled.";
    },
  },
  {
    name: "media_control",
    description: "Control media playback: play_pause, next, previous.",
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: ["play_pause", "next", "previous"] } },
      required: ["action"],
    },
    async run(a) {
      if (!isWin) return unsupported("media_control");
      const map: Record<string, number> = { play_pause: 179, next: 176, previous: 177 };
      const code = map[str(a, "action")];
      if (!code) return "Unknown action. Use play_pause, next or previous.";
      await pressKeys(code, 1);
      return `Sent ${a.action}.`;
    },
  },
  {
    name: "take_screenshot",
    description: "Take a screenshot of the whole screen and save it as a PNG. Returns the file path.",
    parameters: { type: "object", properties: {} },
    async run() {
      const dir = join(os.homedir(), "Pictures", "brute");
      mkdirSync(dir, { recursive: true });
      const out = join(dir, `shot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
      if (isWin) {
        const script = `
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save($env:BRUTE_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()`;
        const r = await ps(script, { BRUTE_OUT: out });
        return r.code === 0 ? `Saved screenshot to ${out}` : fmt(r);
      }
      if (isMac) {
        const r = await exec("screencapture", ["-x", out]);
        return r.code === 0 ? `Saved screenshot to ${out}` : fmt(r);
      }
      return unsupported("take_screenshot");
    },
  },
  {
    name: "clipboard_read",
    description: "Read the current text on the clipboard.",
    parameters: { type: "object", properties: {} },
    async run() {
      if (isWin) return fmt(await ps("Get-Clipboard -Raw"));
      if (isMac) return fmt(await exec("pbpaste", []));
      return unsupported("clipboard_read");
    },
  },
  {
    name: "clipboard_write",
    description: "Put text on the clipboard.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    async run(a) {
      const text = str(a, "text");
      if (!isWin) return unsupported("clipboard_write");
      const r = await ps("Set-Clipboard -Value $env:BRUTE_TEXT", { BRUTE_TEXT: text });
      return r.code === 0 ? `Copied ${text.length} characters to the clipboard.` : fmt(r);
    },
  },
  {
    name: "system_info",
    description: "Get CPU, memory, uptime, OS and battery information.",
    parameters: { type: "object", properties: {} },
    async run() {
      const gb = (n: number) => (n / 1024 ** 3).toFixed(1);
      const lines = [
        `Host: ${os.hostname()} (${os.type()} ${os.release()})`,
        `CPU: ${os.cpus()[0]?.model ?? "unknown"} x${os.cpus().length}`,
        `Memory: ${gb(os.totalmem() - os.freemem())} GB used of ${gb(os.totalmem())} GB`,
        `Uptime: ${(os.uptime() / 3600).toFixed(1)} hours`,
      ];
      if (isWin) {
        const r = await ps(
          "Get-CimInstance Win32_Battery | Select-Object EstimatedChargeRemaining,BatteryStatus | ConvertTo-Json -Compress",
        );
        if (r.stdout.trim()) lines.push(`Battery: ${r.stdout.trim()} (BatteryStatus 2 = charging)`);
        else lines.push("Battery: none detected");
      }
      return lines.join("\n");
    },
  },
  {
    name: "list_processes",
    description: "List the top running processes by memory usage.",
    parameters: {
      type: "object",
      properties: { limit: { type: "number", description: "How many to list (default 15)" } },
    },
    async run(a) {
      const n = Math.min(50, Math.max(1, Math.floor(num(a, "limit", 15))));
      if (isWin) {
        return fmt(
          await ps(
            `Get-Process | Sort-Object WS -Descending | Select-Object -First ${n} Name,Id,@{n='MB';e={[int]($_.WS/1MB)}} | Format-Table -AutoSize | Out-String -Width 200`,
          ),
        );
      }
      return fmt(await exec("ps", ["aux", "--sort=-%mem"]));
    },
  },
  {
    name: "kill_process",
    description: "Force-quit a process by name (e.g. 'chrome') or numeric PID.",
    parameters: {
      type: "object",
      properties: { target: { type: "string", description: "Process name or PID" } },
      required: ["target"],
    },
    dangerous: true,
    describe: (a) => `KILL process "${a?.target}"`,
    async run(a) {
      const target = str(a, "target");
      if (!isWin) return fmt(await exec("pkill", ["-f", target]));
      const isPid = /^\d+$/.test(target);
      const r = await ps(
        isPid ? "Stop-Process -Id ([int]$env:BRUTE_T) -Force" : "Stop-Process -Name $env:BRUTE_T -Force",
        { BRUTE_T: target },
      );
      return r.code === 0 ? `Killed ${target}.` : fmt(r);
    },
  },
  {
    name: "run_shell",
    description:
      "Run any shell command (PowerShell on Windows, bash elsewhere) and return its output. Use for anything the other tools cannot do.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string" },
        cwd: { type: "string", description: "Optional working directory" },
      },
      required: ["command"],
    },
    dangerous: true,
    describe: (a) => `RUN shell command:\n${a?.command}`,
    async run(a) {
      const command = str(a, "command");
      if (isWin) {
        const encoded = Buffer.from(command, "utf16le").toString("base64");
        return fmt(
          await exec(
            "powershell.exe",
            ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded],
            { cwd: a?.cwd, timeout: 60_000 },
          ),
        );
      }
      return fmt(await exec("bash", ["-lc", command], { cwd: a?.cwd, timeout: 60_000 }));
    },
  },
  {
    name: "get_datetime",
    description: "Get the current local date, time and timezone.",
    parameters: { type: "object", properties: {} },
    async run() {
      const d = new Date();
      return `${d.toString()} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`;
    },
  },
];

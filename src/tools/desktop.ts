import { DPI_AWARE, fmt, isWin, ps } from "./exec.js";
import { num, str, type Tool } from "./types.js";

/** Escape characters that SendKeys treats as special. */
function escapeSendKeys(text: string): string {
  return text.replace(/[+^%~(){}[\]]/g, (c) => `{${c}}`).replace(/\r?\n/g, "{ENTER}");
}

const NATIVE = `
Add-Type @"
using System;
using System.Runtime.InteropServices;
public class BruteNative {
  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
  [DllImport("user32.dll")] public static extern void mouse_event(uint f, uint dx, uint dy, uint d, UIntPtr e);
}
"@
`;

const winOnly = (name: string) => `${name} is only available on Windows (this is ${process.platform}).`;

export const desktopTools: Tool[] = [
  {
    name: "list_windows",
    description: "List open application windows (process, id, title). Use before focus_window.",
    parameters: { type: "object", properties: {} },
    async run() {
      if (!isWin) return winOnly("list_windows");
      return fmt(
        await ps(
          "Get-Process | Where-Object { $_.MainWindowTitle } | Select-Object Name,Id,MainWindowTitle | Format-Table -AutoSize | Out-String -Width 200",
        ),
      );
    },
  },
  {
    name: "focus_window",
    description: "Bring a window to the front by (part of) its title or by process id.",
    parameters: {
      type: "object",
      properties: { title: { type: "string", description: "Part of the window title, or a numeric process id" } },
      required: ["title"],
    },
    dangerous: true,
    describe: (a) => `DESKTOP: focus window "${a?.title}"`,
    async run(a) {
      if (!isWin) return winOnly("focus_window");
      const r = await ps(
        "Add-Type -AssemblyName Microsoft.VisualBasic; $t=$env:BRUTE_T; if ($t -match '^\\d+$') { [Microsoft.VisualBasic.Interaction]::AppActivate([int]$t) } else { [Microsoft.VisualBasic.Interaction]::AppActivate($t) }",
        { BRUTE_T: str(a, "title") },
      );
      return r.code === 0 ? `Focused "${a.title}".` : fmt(r);
    },
  },
  {
    name: "desktop_type",
    description: "Type text with the keyboard into whatever window currently has focus. Newlines become Enter.",
    parameters: {
      type: "object",
      properties: { text: { type: "string" } },
      required: ["text"],
    },
    dangerous: true,
    describe: (a) => `DESKTOP: type "${String(a?.text).slice(0, 120)}" into the focused window`,
    async run(a) {
      if (!isWin) return winOnly("desktop_type");
      const r = await ps(
        "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:BRUTE_KEYS)",
        { BRUTE_KEYS: escapeSendKeys(str(a, "text")) },
      );
      return r.code === 0 ? "Typed." : fmt(r);
    },
  },
  {
    name: "desktop_key",
    description:
      "Press a key combination in the focused window using SendKeys syntax: ^ = Ctrl, % = Alt, + = Shift. Examples: '^c' copy, '^v' paste, '%{F4}' close window, '{ENTER}', '{TAB}', '^{ESC}' open Start menu.",
    parameters: {
      type: "object",
      properties: { keys: { type: "string" } },
      required: ["keys"],
    },
    dangerous: true,
    describe: (a) => `DESKTOP: press keys ${a?.keys}`,
    async run(a) {
      if (!isWin) return winOnly("desktop_key");
      const r = await ps(
        "Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait($env:BRUTE_KEYS)",
        { BRUTE_KEYS: str(a, "keys") },
      );
      return r.code === 0 ? `Pressed ${a.keys}.` : fmt(r);
    },
  },
  {
    name: "desktop_click",
    description: "Move the mouse to screen coordinates (x, y in pixels) and click. Use screen_info for the screen size.",
    parameters: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right"] },
        double: { type: "boolean" },
      },
      required: ["x", "y"],
    },
    dangerous: true,
    describe: (a) => `DESKTOP: ${a?.double ? "double-" : ""}${a?.button ?? "left"}-click at (${a?.x}, ${a?.y})`,
    async run(a) {
      if (!isWin) return winOnly("desktop_click");
      const x = Math.round(num(a, "x", 0));
      const y = Math.round(num(a, "y", 0));
      const [down, up] = a?.button === "right" ? [0x08, 0x10] : [0x02, 0x04];
      const clicks = a?.double ? 2 : 1;
      const script = `${DPI_AWARE}${NATIVE}
[BruteNative]::SetCursorPos(${x}, ${y}) | Out-Null
Start-Sleep -Milliseconds 80
1..${clicks} | ForEach-Object { [BruteNative]::mouse_event(${down},0,0,0,[UIntPtr]::Zero); [BruteNative]::mouse_event(${up},0,0,0,[UIntPtr]::Zero); Start-Sleep -Milliseconds 60 }`;
      const r = await ps(script);
      return r.code === 0 ? `Clicked at (${x}, ${y}).` : fmt(r);
    },
  },
  {
    name: "desktop_scroll",
    description:
      "Scroll the mouse wheel at screen coordinates (x, y). Positive amount scrolls up, negative scrolls down; each unit is one wheel notch (about 3 lines).",
    parameters: {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        amount: { type: "number", description: "Wheel notches: 3 = up a little, -5 = down a lot" },
      },
      required: ["x", "y", "amount"],
    },
    dangerous: true,
    describe: (a) => `DESKTOP: scroll ${Number(a?.amount) >= 0 ? "up" : "down"} ${Math.abs(Number(a?.amount) || 0)} at (${a?.x}, ${a?.y})`,
    async run(a) {
      if (!isWin) return winOnly("desktop_scroll");
      const x = Math.round(num(a, "x", 0));
      const y = Math.round(num(a, "y", 0));
      const notches = Math.max(-50, Math.min(50, Math.round(num(a, "amount", -3))));
      const delta = notches * 120;
      const script = `${DPI_AWARE}${NATIVE}
[BruteNative]::SetCursorPos(${x}, ${y}) | Out-Null
Start-Sleep -Milliseconds 80
$d = [BitConverter]::ToUInt32([BitConverter]::GetBytes([int]${delta}), 0)
[BruteNative]::mouse_event(0x0800, 0, 0, $d, [UIntPtr]::Zero)`;
      const r = await ps(script);
      return r.code === 0 ? `Scrolled ${notches > 0 ? "up" : "down"} ${Math.abs(notches)} at (${x}, ${y}).` : fmt(r);
    },
  },
  {
    name: "screen_info",
    description: "Get the screen resolution and the current mouse position.",
    parameters: { type: "object", properties: {} },
    async run() {
      if (!isWin) return winOnly("screen_info");
      return fmt(
        await ps(
          `${DPI_AWARE}
Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.SystemInformation]::VirtualScreen; $p=[System.Windows.Forms.Cursor]::Position; "Screen: $($b.Width)x$($b.Height)  Mouse: $($p.X),$($p.Y)"`,
        ),
      );
    },
  },
];

import { mkdirSync } from "node:fs";
import { join } from "node:path";
import QRCode from "qrcode";
import { dataDir } from "../config/paths.js";
import { exec, isMac, isWin, ps } from "../tools/exec.js";

/**
 * A standard QR code: square modules, black on a WHITE background with a quiet zone, whatever the terminal theme.
 * (Phones can't read light-on-dark QR codes, which is what you get from a naive print in a dark terminal.)
 */
export interface QrMatrix {
  size: number;
  dark: (x: number, y: number) => boolean;
}

export function qrMatrix(text: string): QrMatrix {
  // Error-correction level L keeps the code as small as possible; a screen shows it cleanly so it doesn't need more.
  const q = QRCode.create(text, { errorCorrectionLevel: "L" });
  const size = q.modules.size;
  const data = q.modules.data;
  return { size, dark: (x, y) => x >= 0 && y >= 0 && x < size && y < size && data[y * size + x] === 1 };
}

const RESET = "\x1b[0m";
// 256-colour palette entries 16 (pure black) and 231 (pure white) are fixed by the xterm cube, so unlike the 8/16 theme
// colours they look the same in every terminal theme. They are also short and survive Ink's line wrapping intact.
const BLACK = 16;
const WHITE = 231;
const colour = (dark: boolean) => (dark ? BLACK : WHITE);

export interface QrRun {
  text: string;
  fg: "#000000" | "#ffffff";
  bg: "#000000" | "#ffffff";
}

export interface RenderedQr {
  text: string;
  /** full: every module is a 2-column by 1-row colour block (most robust). compact: two modules per text row. */
  mode: "full" | "compact";
  /** The same picture as styled runs, for UI toolkits (Ink) that must not be handed raw escape codes. */
  runs: QrRun[][];
  columns: number;
  rows: number;
  /** False if even the compact form is bigger than the terminal; use the PNG instead. */
  fits: boolean;
}

/**
 * Pick the biggest standard rendering that fits the terminal in BOTH directions. A QR code taller than the window can't
 * be scanned (and makes Ink repaint the whole screen), so rows matter as much as columns.
 */
export function renderQr(text: string, maxColumns = 80, maxRows = Number.POSITIVE_INFINITY): RenderedQr {
  const m = qrMatrix(text);

  const fullQuiet = 4; // the QR spec's recommended quiet zone
  const fullCols = (m.size + fullQuiet * 2) * 2;
  if (maxColumns >= fullCols && maxRows >= m.size + fullQuiet * 2) {
    const lines: string[] = [];
    const runs: QrRun[][] = [];
    for (let y = -fullQuiet; y < m.size + fullQuiet; y++) {
      let line = "";
      const row: QrRun[] = [];
      let x = -fullQuiet;
      while (x < m.size + fullQuiet) {
        const dark = m.dark(x, y);
        let run = 0;
        while (x < m.size + fullQuiet && m.dark(x, y) === dark) {
          run++;
          x++;
        }
        line += `\x1b[48;5;${colour(dark)}m${"  ".repeat(run)}`;
        const hex = dark ? "#000000" : "#ffffff";
        row.push({ text: "  ".repeat(run), fg: hex, bg: hex });
      }
      lines.push(line + RESET);
      runs.push(row);
    }
    return { text: lines.join("\n"), runs, mode: "full", columns: fullCols, rows: lines.length, fits: true };
  }

  const quiet = 4; // full standard quiet zone in compact mode too
  const cols = m.size + quiet * 2;
  const lines: string[] = [];
  const runs: QrRun[][] = [];
  for (let y = -quiet; y < m.size + quiet; y += 2) {
    let line = "";
    let last = "";
    const row: QrRun[] = [];
    for (let x = -quiet; x < m.size + quiet; x++) {
      const top = colour(m.dark(x, y));
      const bottom = colour(m.dark(x, y + 1));
      // "▀" paints the top half in the foreground colour and the bottom half in the background colour.
      const style = `\x1b[38;5;${top};48;5;${bottom}m`;
      if (style !== last) line += style;
      last = style;
      line += "▀";
      const fg = m.dark(x, y) ? "#000000" : "#ffffff";
      const bg = m.dark(x, y + 1) ? "#000000" : "#ffffff";
      const prev = row[row.length - 1];
      if (prev && prev.fg === fg && prev.bg === bg) prev.text += "▀";
      else row.push({ text: "▀", fg, bg });
    }
    lines.push(line + RESET);
    runs.push(row);
  }
  return { text: lines.join("\n"), runs, mode: "compact", columns: cols, rows: lines.length, fits: maxColumns >= cols && maxRows >= lines.length };
}

export const qrPngPath = () => join(dataDir(), "whatsapp-qr.png");

/** Save the QR as a normal PNG image: the fallback when a terminal font mangles block characters. */
export async function saveQrPng(text: string, path = qrPngPath()): Promise<string> {
  mkdirSync(dataDir(), { recursive: true });
  await QRCode.toFile(path, text, { errorCorrectionLevel: "L", margin: 4, width: 640, color: { dark: "#000000", light: "#FFFFFF" } });
  return path;
}

/** Open a file in the default viewer (used to show the QR as an image). */
export async function openFile(path: string): Promise<boolean> {
  if (isWin) return (await ps("Start-Process -FilePath $env:BRUTE_TARGET", { BRUTE_TARGET: path })).code === 0;
  return (await exec(isMac ? "open" : "xdg-open", [path])).code === 0;
}

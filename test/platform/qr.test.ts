import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import jsQR from "jsqr";
import sharp from "sharp";
import { qrMatrix, renderQr, saveQrPng } from "../../src/platform/qr.js";

// Shaped like a real WhatsApp pairing payload: ref,noise-key,identity-key,adv-secret
const PAYLOAD = `2@${"Ab3_".repeat(25)},${"k".repeat(43)}=,${"i".repeat(43)}=,${"s".repeat(43)}=`;

/**
 * Read an ANSI render back into a grid of "is this module dark?" with a tiny terminal emulator: it tracks the current
 * foreground/background colour set by SGR codes and reads what each character cell would look like on screen.
 */
function parseRender(text: string, mode: "full" | "compact"): boolean[][] {
  const rows: boolean[][] = [];
  for (const line of text.split("\n")) {
    let fg = 231;
    let bg = 231;
    const cells: { top: boolean; bottom: boolean }[] = [];
    for (let i = 0; i < line.length; ) {
      const esc = /^\x1b\[([0-9;]*)m/.exec(line.slice(i));
      if (esc) {
        const p = esc[1] === "" ? ["0"] : esc[1].split(";");
        for (let k = 0; k < p.length; k++) {
          if (p[k] === "0") fg = bg = 231;
          else if (p[k] === "38" && p[k + 1] === "5") (fg = Number(p[k + 2])), (k += 2);
          else if (p[k] === "48" && p[k + 1] === "5") (bg = Number(p[k + 2])), (k += 2);
          else assert.fail(`unexpected SGR code ${p[k]}`);
        }
        i += esc[0].length;
        continue;
      }
      assert.ok(line[i] !== "\x1b", "stray escape character");
      const ch = line[i++];
      assert.ok(ch === " " || ch === "▀", `unexpected char ${JSON.stringify(ch)}`);
      const f = fg === 16;
      const b = bg === 16;
      cells.push(ch === "▀" ? { top: f, bottom: b } : { top: b, bottom: b });
    }
    if (mode === "full") {
      const row: boolean[] = [];
      for (let c = 0; c < cells.length; c += 2) {
        assert.equal(cells[c].top, cells[c + 1].top, "a module is two identical cells wide");
        row.push(cells[c].top);
      }
      rows.push(row);
    } else {
      rows.push(cells.map((c) => c.top), cells.map((c) => c.bottom));
    }
  }
  return rows;
}

/** Paint a module grid to an image the way a phone camera would see it, then decode it with a real QR decoder. */
async function decode(grid: boolean[][], cellW: number, cellH: number): Promise<string | undefined> {
  const px = 6;
  const w = grid[0].length * px;
  const h = grid.length * px;
  const raw = Buffer.alloc(w * h * 4, 255);
  for (let y = 0; y < grid.length; y++)
    for (let x = 0; x < grid[y].length; x++)
      if (grid[y][x])
        for (let dy = 0; dy < px; dy++)
          for (let dx = 0; dx < px; dx++) {
            const i = ((y * px + dy) * w + x * px + dx) * 4;
            raw[i] = raw[i + 1] = raw[i + 2] = 0;
          }
  void cellW;
  void cellH;
  const { data, info } = await sharp(raw, { raw: { width: w, height: h, channels: 4 } }).raw().toBuffer({ resolveWithObject: true });
  return jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data;
}

test("full-size render is a standard QR: square modules, white quiet zone, decodes to the payload", async () => {
  const r = renderQr(PAYLOAD, 200);
  assert.equal(r.mode, "full");
  assert.ok(r.fits);
  const grid = parseRender(r.text, "full");
  const m = qrMatrix(PAYLOAD);
  assert.equal(grid.length, m.size + 8, "rows = modules + 4 quiet modules each side");
  assert.equal(grid[0].length, m.size + 8);
  assert.ok(grid[0].every((c) => !c) && grid[grid.length - 1].every((c) => !c), "quiet zone is white");
  assert.equal(await decode(grid, 2, 1), PAYLOAD);
});

test("compact render (narrow terminals) still decodes to the payload", async () => {
  const r = renderQr(PAYLOAD, 70);
  assert.equal(r.mode, "compact");
  assert.ok(r.fits);
  assert.ok(r.columns <= 70);
  const grid = parseRender(r.text, "compact");
  assert.equal(await decode(grid, 1, 1), PAYLOAD);
});

test("reports when even the compact form will not fit", () => {
  assert.equal(renderQr(PAYLOAD, 40).fits, false);
});

test("a wide but SHORT terminal gets the compact code, because a QR taller than the window can't be scanned", async () => {
  const r = renderQr(PAYLOAD, 200, 40);
  assert.equal(r.mode, "compact");
  assert.ok(r.fits);
  assert.ok(r.rows <= 40, `rows ${r.rows}`);
  const grid = parseRender(r.text, "compact");
  assert.equal(grid[0].length, qrMatrix(PAYLOAD).size + 8, "4-module quiet zone on every side");
  assert.equal(await decode(grid, 1, 1), PAYLOAD);
});

test("too short even for compact: does not fit (the UI then points to the PNG)", () => {
  assert.equal(renderQr(PAYLOAD, 200, 20).fits, false);
});

test("PNG fallback is a valid, scannable image", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brute-qr-"));
  try {
    const path = await saveQrPng(PAYLOAD, join(dir, "qr.png"));
    const { data, info } = await sharp(path).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.equal(jsQR(new Uint8ClampedArray(data), info.width, info.height)?.data, PAYLOAD);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import OpenAI from "openai";
import sharp from "sharp";
import type { Config } from "../config/config.js";
import { DPI_AWARE, exec, isMac, isWin, ps } from "../tools/exec.js";

export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Annotated {
  jpeg: Buffer;
  /** Size of the image the model sees. */
  outWidth: number;
  outHeight: number;
  /** Real screen size in pixels. */
  screenWidth: number;
  screenHeight: number;
  /** The part of the screen shown (the whole screen unless a region was requested). */
  region: Region;
  /** Distance between grid lines in REAL screen pixels. */
  step: number;
  /** Image pixels per real screen pixel. */
  scale: number;
}

/**
 * Capture the whole virtual screen as PNG, in real physical pixels. The process is made DPI-aware first; otherwise on a
 * scaled display (125%, 150%...) Windows reports shrunken coordinates and clicks land in the wrong place.
 * Set BRUTE_FAKE_SCREEN=/path/to.png to use a fixed image (tests, headless machines).
 */
export async function captureScreenPng(): Promise<Buffer> {
  const fake = process.env.BRUTE_FAKE_SCREEN;
  if (fake) return readFileSync(fake);

  const dir = mkdtempSync(join(tmpdir(), "brute-shot-"));
  const out = join(dir, "screen.png");
  try {
    if (isWin) {
      const script = `${DPI_AWARE}
Add-Type -AssemblyName System.Windows.Forms,System.Drawing
$b = [System.Windows.Forms.SystemInformation]::VirtualScreen
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size)
$bmp.Save($env:BRUTE_OUT, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose()`;
      const r = await ps(script, { BRUTE_OUT: out });
      if (r.code !== 0) throw new Error(`Screenshot failed: ${r.stderr.trim() || r.stdout.trim() || `exit ${r.code}`}`);
    } else if (isMac) {
      const r = await exec("screencapture", ["-x", "-t", "png", out]);
      if (r.code !== 0) throw new Error(`Screenshot failed: ${r.stderr.trim() || `exit ${r.code}`}`);
    } else {
      throw new Error(`Screenshots are only implemented for Windows and macOS (this is ${process.platform}).`);
    }
    return readFileSync(out);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const STEPS = [10, 20, 25, 50, 100, 200, 250, 500, 1000];
export const niceStep = (target: number) => STEPS.find((s) => s >= target) ?? 1000;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));
const FONT = "DejaVu Sans, Segoe UI, Arial, Helvetica, sans-serif";

function gridSvg(w: number, h: number, r: Region, scale: number, step: number): string {
  const label = (text: string | number, x: number, y: number, anchor: "start" | "end") =>
    `<text x="${x.toFixed(1)}" y="${y.toFixed(1)}" font-family="${FONT}" font-size="13" font-weight="bold" fill="#FFE14D" stroke="#000" stroke-width="3" paint-order="stroke" text-anchor="${anchor}">${text}</text>`;
  const parts: string[] = [];

  for (let v = Math.ceil(r.x / step) * step; v < r.x + r.width; v += step) {
    const px = (v - r.x) * scale;
    parts.push(`<line x1="${px.toFixed(1)}" y1="0" x2="${px.toFixed(1)}" y2="${h}" stroke="rgba(255,40,40,0.55)" stroke-width="1"/>`);
    parts.push(label(v, px + 3, 14, "start"), label(v, px + 3, h - 5, "start"));
  }
  for (let v = Math.ceil(r.y / step) * step; v < r.y + r.height; v += step) {
    const py = (v - r.y) * scale;
    parts.push(`<line x1="0" y1="${py.toFixed(1)}" x2="${w}" y2="${py.toFixed(1)}" stroke="rgba(255,40,40,0.55)" stroke-width="1"/>`);
    parts.push(label(v, 3, py - 3, "start"), label(v, w - 3, py - 3, "end"));
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}">${parts.join("")}</svg>`;
}

/**
 * Turn a raw screenshot into what the model sees: optionally cropped and zoomed to `region`, downscaled to a sane
 * size, with a labelled grid whose numbers are REAL screen pixel coordinates (so the model can click what it reads).
 */
export async function annotate(
  png: Buffer,
  opts: { region?: Region; grid?: boolean; maxWidth?: number; maxHeight?: number } = {},
): Promise<Annotated> {
  const meta = await sharp(png).metadata();
  const W = meta.width ?? 0;
  const H = meta.height ?? 0;
  if (!W || !H) throw new Error("Could not read the screenshot.");

  let region: Region = { x: 0, y: 0, width: W, height: H };
  if (opts.region) {
    const x = clamp(Math.round(opts.region.x), 0, W - 1);
    const y = clamp(Math.round(opts.region.y), 0, H - 1);
    region = {
      x,
      y,
      width: clamp(Math.round(opts.region.width), 16, W - x),
      height: clamp(Math.round(opts.region.height), 16, H - y),
    };
  }

  const maxW = opts.maxWidth ?? 1568;
  const maxH = opts.maxHeight ?? 1100;
  const limit = Math.min(maxW / region.width, maxH / region.height);
  // Full screen is only ever shrunk; a zoomed region may be enlarged up to 3x so small text becomes legible.
  const scale = opts.region ? Math.min(3, limit) : Math.min(1, limit);
  const outWidth = Math.max(1, Math.round(region.width * scale));
  const outHeight = Math.max(1, Math.round(region.height * scale));
  const step = niceStep(130 / scale);

  let img = sharp(png)
    .extract({ left: region.x, top: region.y, width: region.width, height: region.height })
    .resize(outWidth, outHeight, { fit: "fill", kernel: "lanczos3" });
  if (opts.grid !== false) {
    img = img.composite([{ input: Buffer.from(gridSvg(outWidth, outHeight, region, scale, step)), top: 0, left: 0 }]);
  }
  const jpeg = await img.jpeg({ quality: 82 }).toBuffer();
  return { jpeg, outWidth, outHeight, screenWidth: W, screenHeight: H, region, step, scale };
}

const VISION_SYSTEM =
  "You are the eyes of a computer-control agent. The screenshot has a labelled coordinate grid: the numbers on the grid lines are REAL screen pixel coordinates " +
  "(x along the top and bottom edges, y along the left and right edges). Answer the question precisely and concisely. " +
  "For every clickable element you mention, give its centre as (x, y) in those pixel coordinates, estimated from the nearest grid lines. " +
  "Read visible text exactly. If a position is uncertain, say so and name a small region the agent should zoom into.";

/** Ask a separate vision model about a screenshot (used when the main model can't see images). */
export async function describeImage(cfg: Config, jpegBase64: string, question: string, signal?: AbortSignal): Promise<string> {
  const client = new OpenAI({ apiKey: cfg.visionApiKey, baseURL: cfg.visionBaseURL });
  const res = await client.chat.completions.create(
    {
      model: cfg.visionModel,
      temperature: 0,
      messages: [
        { role: "system", content: VISION_SYSTEM },
        {
          role: "user",
          content: [
            { type: "text", text: question },
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpegBase64}` } },
          ],
        },
      ],
    },
    { signal },
  );
  const text = res.choices[0]?.message?.content?.trim();
  if (!text) throw new Error("The vision model returned nothing.");
  return text;
}

/** Capture the screen and save it as a PNG under ~/Pictures/brute. Returns the file path. */
export async function saveScreenshot(): Promise<string> {
  const dir = process.env.BRUTE_SHOT_DIR || join(homedir(), "Pictures", "brute");
  mkdirSync(dir, { recursive: true });
  const out = join(dir, `shot-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
  writeFileSync(out, await captureScreenPng());
  return out;
}

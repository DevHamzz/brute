import { existsSync } from "node:fs";
import { basename } from "node:path";
import type { Config } from "../config/config.js";
import { annotate, captureScreenPng, describeImage, saveScreenshot, type Region } from "../platform/vision.js";
import { str, type Tool } from "./types.js";

function parseRegion(v: unknown): Region | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const [x, y, width, height] = [r.x, r.y, r.width, r.height].map(Number);
  if ([x, y, width, height].some((n) => !Number.isFinite(n))) return undefined;
  return { x, y, width, height };
}

export function visionTools(cfg: Config): Tool[] {
  return [
    {
      name: "look_at_screen",
      description:
        "Look at the user's actual screen. Returns a screenshot with a labelled grid whose numbers are REAL screen pixel coordinates, so you can click what you see with desktop_click(x, y). " +
        "Call it with no region first to see everything. For precision, call it again with `region` {x, y, width, height} around your target: that crops and zooms in with a finer grid. " +
        "Look again after clicking or typing to verify the result. Use `question` to say what you are looking for.",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "What to look for or answer, e.g. 'where is the Send button?'" },
          region: {
            type: "object",
            description: "Zoom into this part of the screen (real pixel coordinates)",
            properties: { x: { type: "number" }, y: { type: "number" }, width: { type: "number" }, height: { type: "number" } },
          },
          grid: { type: "boolean", description: "Draw the coordinate grid (default true)" },
        },
      },
      async run(a, ctx) {
        if (cfg.visionMode === "off") {
          throw new Error(
            "Vision is not configured. In .env set VISION=inline (if your main model accepts images, e.g. Gemini) or VISION_MODEL=<a vision model id> (e.g. qwen/qwen3.8-27b on Groq).",
          );
        }
        const shot = await captureScreenPng();
        const ann = await annotate(shot, { region: parseRegion(a?.region), grid: a?.grid !== false });
        const b64 = ann.jpeg.toString("base64");
        const r = ann.region;
        const view =
          r.width === ann.screenWidth && r.height === ann.screenHeight
            ? `Whole screen, ${ann.screenWidth}x${ann.screenHeight}px.`
            : `Zoomed region x=${r.x}, y=${r.y}, ${r.width}x${r.height}px of a ${ann.screenWidth}x${ann.screenHeight}px screen.`;
        const info = `${view} Grid lines every ${ann.step}px; labels are real screen pixel coordinates (x along top/bottom, y along left/right).`;
        const question = typeof a?.question === "string" ? a.question.trim() : "";

        if (cfg.visionMode === "inline") {
          return {
            text: `${info}${question ? ` Looking for: ${question}.` : ""} The screenshot follows.`,
            images: [{ mime: "image/jpeg", base64: b64 }],
          };
        }
        const answer = await describeImage(
          cfg,
          b64,
          question || "Describe what is on the screen: the windows, buttons, text fields and menus, with the centre (x, y) of each clickable thing.",
          ctx.signal,
        );
        return `${info}\n${answer}`;
      },
    },
    {
      name: "screenshot_to_phone",
      description:
        "Take a screenshot and send it to the user's phone over WhatsApp (when running from the phone or as a job). In the terminal it only saves the file and returns the path.",
      parameters: { type: "object", properties: {} },
      async run(_a, ctx) {
        const path = await saveScreenshot();
        if (!ctx.sendFile) return `Screenshot saved to ${path}. (Not running remotely, so nothing was sent.)`;
        await ctx.sendFile(path, "Your screen");
        return `Screenshot sent to the phone (${basename(path)}).`;
      },
    },
    {
      name: "share_file",
      description:
        "Send any file from the computer to the user's phone over WhatsApp (when running from the phone or as a job). Use screenshot_to_phone for screenshots.",
      parameters: {
        type: "object",
        properties: { path: { type: "string" }, caption: { type: "string" } },
        required: ["path"],
      },
      dangerous: true,
      describe: (a) => `SEND FILE to your phone: ${a?.path}`,
      async run(a, ctx) {
        const path = str(a, "path");
        if (!existsSync(path)) throw new Error(`No such file: ${path}`);
        if (!ctx.sendFile) return `Not running remotely, so nothing was sent. The file is at ${path}.`;
        return ctx.sendFile(path, typeof a?.caption === "string" ? a.caption : undefined);
      },
    },
  ];
}

import dotenv from "dotenv";
import { homedir } from "node:os";
import { join } from "node:path";

// Load .env from the current folder first, then from ~/.brute/.env so BRUTE works from anywhere.
dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
dotenv.config({ path: join(homedir(), ".brute", ".env"), quiet: true } as dotenv.DotenvConfigOptions);

export type VisionMode = "inline" | "separate" | "off";

interface Preset {
  baseURL: string;
  model: string;
  label: string;
  vision: { mode: VisionMode; model?: string };
}

// Model names change often. Defaults below were checked against each provider's docs in Dec 2026;
// override with MODEL / VISION_MODEL in .env if a provider renames something.
const PRESETS: Record<string, Preset> = {
  groq: {
    label: "Groq",
    baseURL: "https://api.groq.com/openai/v1",
    model: "llama-3.3-70b-versatile",
    // The text model can't see images, so screenshots go to a separate vision model.
    vision: { mode: "separate", model: "qwen/qwen3.8-27b" },
  },
  gemini: {
    label: "Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-3.8-flash",
    // Gemini models take images directly.
    vision: { mode: "inline" },
  },
  openrouter: {
    label: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    model: "meta-llama/llama-3.3-70b-instruct:free",
    // Free-model availability churns, so no default: set VISION_MODEL to enable vision.
    vision: { mode: "off" },
  },
};

export interface Config {
  provider: string;
  providerLabel: string;
  apiKey: string;
  baseURL: string;
  model: string;
  yolo: boolean;
  dataDir: string;
  /** inline: send screenshots to the main model. separate: a second vision model describes them. off: no vision. */
  visionMode: VisionMode;
  visionModel: string;
  visionApiKey: string;
  visionBaseURL: string;
}

export function loadConfig(): Config {
  const provider = (process.env.PROVIDER ?? "groq").toLowerCase();
  const preset = PRESETS[provider] ?? PRESETS.groq;

  const forced = (process.env.VISION ?? "").toLowerCase();
  let visionMode: VisionMode = preset.vision.mode;
  const visionModel = process.env.VISION_MODEL ?? preset.vision.model ?? "";
  if (forced === "inline" || forced === "separate" || forced === "off") visionMode = forced;
  else if (process.env.VISION_MODEL) visionMode = "separate";
  if (visionMode === "separate" && !visionModel) visionMode = "off";

  const apiKey = process.env.API_KEY ?? "";
  const baseURL = process.env.BASE_URL ?? preset.baseURL;
  return {
    provider,
    providerLabel: preset.label,
    apiKey,
    baseURL,
    model: process.env.MODEL ?? preset.model,
    yolo: process.env.BRUTE_YOLO === "1",
    dataDir: join(homedir(), ".brute"),
    visionMode,
    visionModel,
    visionApiKey: process.env.VISION_API_KEY ?? apiKey,
    visionBaseURL: process.env.VISION_BASE_URL ?? baseURL,
  };
}

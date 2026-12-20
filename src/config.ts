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
  /** A small, fast model for easy chat (saves quota). */
  fastModel?: string;
  /** Used when the main model keeps failing (overloaded, rate limited). */
  fallbackModel?: string;
  /** Speech-to-text for WhatsApp voice notes. */
  stt?: { kind: "whisper" | "gemini"; model: string };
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
    fastModel: "llama-3.1-8b-instant",
    fallbackModel: "openai/gpt-oss-120b",
    stt: { kind: "whisper", model: "whisper-large-v3-turbo" },
  },
  gemini: {
    label: "Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-3.8-flash",
    // Gemini models take images directly.
    vision: { mode: "inline" },
    fastModel: "gemini-3.5-flash-lite",
    fallbackModel: "gemini-3.6-flash",
    stt: { kind: "gemini", model: "gemini-3.8-flash" },
  },
  // Names and URL from DeepSeek's own docs (api-docs.deepseek.com). Paid, but very cheap; no free tier.
  deepseek: {
    label: "DeepSeek",
    baseURL: "https://api.deepseek.com",
    model: "deepseek-flash",
    vision: { mode: "off" },
    fallbackModel: "deepseek-v4-pro",
  },
  openrouter: {
    label: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    model: "meta-llama/llama-3.3-70b-instruct:free",
    // Free-model availability churns, so no default: set VISION_MODEL to enable vision.
    vision: { mode: "off" },
  },
};

/** Another provider BRUTE can switch to when the main one is down, slow or out of quota. */
export interface Backup {
  id: string;
  label: string;
  apiKey: string;
  baseURL: string;
  model: string;
}

export interface Config {
  /** Providers to fail over to, in order. Empty = no failover. */
  backups: Backup[];
  /** failover: keep the main provider first. fastest: prefer whichever has been answering fastest lately. */
  strategy: "failover" | "fastest";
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
  /** "" = none. */
  fallbackModel: string;
  /** "" = router off. */
  fastModel: string;
  /** Daily token budget for the usage warning (0 = no budget). */
  dailyTokenBudget: number;
  /** Telegram bot token ("" = Telegram off). */
  telegramToken: string;
  /** Speech-to-text for voice notes. kind "off" = voice notes are not transcribed. */
  stt: { kind: "whisper" | "gemini" | "off"; model: string; apiKey: string; baseURL: string };
}

const offValue = (v: string | undefined) => (v ?? "").trim().toLowerCase() === "off";

/** Backups come from BACKUP_PROVIDERS (comma list, or "off"); if unset, every other provider that has a key is used. */
function loadBackups(primary: string): Backup[] {
  const raw = (process.env.BACKUP_PROVIDERS ?? "").trim().toLowerCase();
  if (raw === "off" || raw === "none") return [];
  const ids = raw ? raw.split(/[\s,]+/).filter(Boolean) : ["groq", "gemini", "deepseek", "openrouter"];
  const out: Backup[] = [];
  for (const id of ids) {
    const preset = PRESETS[id];
    if (!preset || id === primary || out.some((b) => b.id === id)) continue;
    const key = (process.env[`${id.toUpperCase()}_API_KEY`] ?? "").trim();
    if (!key) continue;
    out.push({
      id,
      label: preset.label,
      apiKey: key,
      baseURL: process.env[`${id.toUpperCase()}_BASE_URL`] ?? preset.baseURL,
      model: process.env[`${id.toUpperCase()}_MODEL`] ?? preset.model,
    });
  }
  return out;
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

  const fallbackEnv = process.env.FALLBACK_MODEL;
  const fallbackModel = offValue(fallbackEnv) ? "" : fallbackEnv ?? preset.fallbackModel ?? "";
  const fastEnv = process.env.FAST_MODEL;
  const fastModel = offValue(process.env.ROUTER) || offValue(fastEnv) ? "" : fastEnv ?? preset.fastModel ?? "";

  const sttEnv = (process.env.STT ?? "").toLowerCase();
  let sttKind: "whisper" | "gemini" | "off" = preset.stt?.kind ?? "off";
  if (sttEnv === "whisper" || sttEnv === "gemini" || sttEnv === "off") sttKind = sttEnv;
  else if (process.env.STT_MODEL && process.env.STT_BASE_URL) sttKind = "whisper";
  const sttModel = process.env.STT_MODEL ?? (sttKind === preset.stt?.kind ? preset.stt?.model : sttKind === "whisper" ? "whisper-large-v3-turbo" : "gemini-3.8-flash") ?? "";
  return {
    backups: loadBackups(provider),
    strategy: (process.env.PROVIDER_STRATEGY ?? "").trim().toLowerCase() === "fastest" ? "fastest" : "failover",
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
    fallbackModel: fallbackModel === (process.env.MODEL ?? preset.model) ? "" : fallbackModel,
    fastModel: fastModel === (process.env.MODEL ?? preset.model) ? "" : fastModel,
    telegramToken: (process.env.TELEGRAM_BOT_TOKEN ?? "").trim(),
    dailyTokenBudget: Math.max(0, Number(process.env.DAILY_TOKEN_BUDGET) || 0),
    stt: { kind: sttKind, model: sttModel, apiKey: process.env.STT_API_KEY ?? apiKey, baseURL: process.env.STT_BASE_URL ?? baseURL },
  };
}

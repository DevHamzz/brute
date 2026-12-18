import dotenv from "dotenv";
import { homedir } from "node:os";
import { join } from "node:path";

// Load .env from the current folder first, then from ~/.brute/.env so BRUTE works from anywhere.
dotenv.config({ quiet: true } as dotenv.DotenvConfigOptions);
dotenv.config({ path: join(homedir(), ".brute", ".env"), quiet: true } as dotenv.DotenvConfigOptions);

const PRESETS: Record<string, { baseURL: string; model: string; label: string }> = {
  groq: {
    label: "Groq",
    baseURL: "https://api.groq.com/openai/v1",
    model: "llama-3.3-70b-versatile",
  },
  gemini: {
    label: "Gemini",
    baseURL: "https://generativelanguage.googleapis.com/v1beta/openai/",
    model: "gemini-2.5-flash",
  },
  openrouter: {
    label: "OpenRouter",
    baseURL: "https://openrouter.ai/api/v1",
    model: "meta-llama/llama-3.3-70b-instruct:free",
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
}

export function loadConfig(): Config {
  const provider = (process.env.PROVIDER ?? "groq").toLowerCase();
  const preset = PRESETS[provider] ?? PRESETS.groq;
  return {
    provider,
    providerLabel: preset.label,
    apiKey: process.env.API_KEY ?? "",
    baseURL: process.env.BASE_URL ?? preset.baseURL,
    model: process.env.MODEL ?? preset.model,
    yolo: process.env.BRUTE_YOLO === "1",
    dataDir: join(homedir(), ".brute"),
  };
}

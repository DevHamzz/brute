#!/usr/bin/env node
import React from "react";
import { render } from "ink";
import { loadConfig } from "./config.js";
import { ToolHost } from "./tools/host.js";
import { buildTools } from "./tools/index.js";
import { App } from "./ui/App.js";
import { WhatsApp } from "./whatsapp.js";

const cfg = loadConfig();

if (!cfg.apiKey || cfg.apiKey.includes("paste-your-key")) {
  const y = (s: string) => `\x1b[38;2;242;183;5m${s}\x1b[0m`;
  const r = (s: string) => `\x1b[38;2;193;18;31m${s}\x1b[0m`;
  console.log(`
${r("█▀▀ NO API KEY ▀▀█")}

BRUTE needs a free LLM key. Pick one:
  ${y("Groq")}        https://console.groq.com/keys          (PROVIDER=groq)
  ${y("Gemini")}      https://aistudio.google.com/apikey     (PROVIDER=gemini)
  ${y("OpenRouter")}  https://openrouter.ai/keys             (PROVIDER=openrouter)

Then copy ${y(".env.example")} to ${y(".env")} and fill in PROVIDER and API_KEY.
(You can also put it in ~/.brute/.env so BRUTE works from any folder.)
`);
  process.exit(1);
}

const wa = new WhatsApp();
const host = new ToolHost();
host.setBuiltin(buildTools(wa, host));

const app = render(<App cfg={cfg} wa={wa} host={host} />);
await app.waitUntilExit();
wa.close();
await host.shutdown();
process.exit(0);

#!/usr/bin/env node
import React from "react";
import { render } from "ink";
import { loadConfig } from "./config/config.js";
import { installCrashGuard } from "./core/crashguard.js";
import { runDaemon } from "./core/daemon.js";
import { Engine, readLock } from "./core/engine.js";
import { JobStore } from "./automation/jobs.js";
import { getSettings } from "./config/settings.js";
import { ToolHost } from "./tools/host.js";
import { App } from "./ui/App.js";
import { WhatsApp } from "./channels/whatsapp.js";

installCrashGuard();
const command = process.argv[2];

// Commands that don't need an API key.
if (command === "stop") {
  const lock = readLock();
  if (!lock) {
    console.log("BRUTE is not running in the background.");
  } else {
    try {
      process.kill(lock.pid);
      console.log(`Stopped BRUTE (pid ${lock.pid}, ${lock.mode}).`);
    } catch (e) {
      console.log(`Could not stop pid ${lock.pid}: ${(e as Error).message}`);
    }
  }
  process.exit(0);
}

if (command === "status") {
  const lock = readLock();
  const s = getSettings();
  const jobs = new JobStore().list();
  console.log(lock ? `Running: pid ${lock.pid} (${lock.mode}) since ${lock.started}` : "Not running.");
  console.log(`Remote control: ${s.remote.enabled ? "ON" : "off"}${s.remote.allow.length ? ` (also allowed: ${s.remote.allow.join(", ")})` : ""}`);
  console.log(`Jobs: ${jobs.length}`);
  process.exit(0);
}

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
const engine = new Engine(cfg, wa, host);

if (command === "daemon") {
  await runDaemon(engine, wa, host);
} else {
  const app = render(<App cfg={cfg} wa={wa} host={host} engine={engine} />);
  await app.waitUntilExit();
  await engine.stop();
  await host.shutdown();
  process.exit(0);
}

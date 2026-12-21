import assert from "node:assert/strict";
import { test } from "node:test";
import { isolateHome } from "../helpers.js";

isolateHome();
const { loadConfig } = await import("../../src/config/config.js");
const keys = ["PROVIDER", "API_KEY", "GROQ_API_KEY", "GEMINI_API_KEY", "DEEPSEEK_API_KEY", "OPENROUTER_API_KEY", "BACKUP_PROVIDERS", "OPENROUTER_MODEL", "PROVIDER_STRATEGY"];
function withEnv(env: Record<string, string>, fn: () => void) {
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  for (const k of keys) delete process.env[k];
  Object.assign(process.env, env);
  try {
    fn();
  } finally {
    for (const k of keys) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  }
}

test("other providers with a key become backups; the main one is not repeated", () =>
  withEnv({ PROVIDER: "groq", API_KEY: "g", GROQ_API_KEY: "g", OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "m" }, () => {
    const c = loadConfig();
    assert.deepEqual(c.backups.map((b) => b.id), ["gemini", "openrouter"]);
    assert.equal(c.backups[1].apiKey, "o");
    assert.equal(c.strategy, "failover");
  }));

test("BACKUP_PROVIDERS sets the order, off disables, model can be overridden", () => {
  withEnv({ PROVIDER: "groq", API_KEY: "g", OPENROUTER_API_KEY: "o", GEMINI_API_KEY: "m", BACKUP_PROVIDERS: "openrouter, gemini", OPENROUTER_MODEL: "x/y:free", PROVIDER_STRATEGY: "fastest" }, () => {
    const c = loadConfig();
    assert.deepEqual(c.backups.map((b) => b.id), ["openrouter", "gemini"]);
    assert.equal(c.backups[0].model, "x/y:free");
    assert.equal(c.strategy, "fastest");
  });
  withEnv({ PROVIDER: "groq", API_KEY: "g", OPENROUTER_API_KEY: "o", BACKUP_PROVIDERS: "off" }, () => assert.deepEqual(loadConfig().backups, []));
  withEnv({ PROVIDER: "groq", API_KEY: "g" }, () => assert.deepEqual(loadConfig().backups, []));
});

test("DeepSeek preset uses the documented URL and model, as main or as backup", () => {
  withEnv({ PROVIDER: "groq", API_KEY: "g", DEEPSEEK_API_KEY: "d" }, () => {
    const b = loadConfig().backups[0];
    assert.deepEqual([b.id, b.baseURL, b.model], ["deepseek", "https://api.deepseek.com", "deepseek-flash"]);
  });
  withEnv({ PROVIDER: "deepseek", API_KEY: "d" }, () => {
    const c = loadConfig();
    assert.equal(c.model, "deepseek-flash");
    assert.equal(c.fallbackModel, "deepseek-v4-pro");
  });
});

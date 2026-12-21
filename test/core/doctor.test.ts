import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cfgFor, isolateHome } from "../helpers.js";

isolateHome();
const { runDoctor, formatDoctor, envProblems } = await import("../../src/core/doctor.js");

const resp = (status: number, body: any = { data: [] }) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
const base = { hasCommand: async () => true, readClipboard: async () => "x", envFiles: [] as string[] };
const get = (cs: any[], name: RegExp) => cs.find((c) => name.test(c.name));

test("good key, models present", async () => {
  const cfg = cfgFor("http://x/v1", { provider: "groq", providerLabel: "Groq", apiKey: "gsk_abc", model: "m1" });
  const models = { data: ["m1", "a", "b", "c", "d", "e"].map((id) => ({ id })) };
  const cs = await runDoctor(cfg, { ...base, fetch: async () => resp(200, models) });
  assert.equal(get(cs, /Groq/).level, "ok");
});

test("rejected key says so and suggests the right key shape", async () => {
  const cfg = cfgFor("http://x/v1", { provider: "groq", providerLabel: "Groq", apiKey: "AIzaWrongProvider" });
  const cs = await runDoctor(cfg, { ...base, fetch: async () => resp(401) });
  const c = get(cs, /Groq/);
  assert.equal(c.level, "fail");
  assert.match(c.detail, /rejected/);
  assert.match(c.detail, /Groq keys start with gsk_/);
});

test("model the provider doesn't offer is flagged; missing key; unreachable; timeout", async () => {
  const many = { data: ["a", "b", "c", "d", "e", "f"].map((id) => ({ id })) };
  let cs = await runDoctor(cfgFor("http://x", { model: "gone" }), { ...base, fetch: async () => resp(200, many) });
  assert.match(get(cs, /Mock/).detail, /model not offered: gone/);
  cs = await runDoctor(cfgFor("http://x", { apiKey: "" }), { ...base, fetch: async () => resp(200) });
  assert.equal(get(cs, /Mock/).level, "fail");
  cs = await runDoctor(cfgFor("http://x"), { ...base, fetch: async () => { throw new Error("ENOTFOUND"); } });
  assert.match(get(cs, /Mock/).detail, /can't reach it: ENOTFOUND/);
  cs = await runDoctor(cfgFor("http://x"), { ...base, timeoutMs: 30, fetch: (_u: string, i: any) => new Promise((_ok, no) => i.signal.addEventListener("abort", () => no(Object.assign(new Error("x"), { name: "AbortError" })))) });
  assert.match(get(cs, /Mock/).detail, /no answer within/);
});

test("backups are checked too, and a missing backup is a warning", async () => {
  const b = { id: "openrouter", label: "OpenRouter", apiKey: "sk-or-1", baseURL: "http://o", model: "x:free" };
  const cs = await runDoctor(cfgFor("http://x", { backups: [b] }), { ...base, fetch: async (u: string) => (u.startsWith("http://o") ? resp(429) : resp(200)) });
  assert.match(get(cs, /OpenRouter/).detail, /rate limited/);
  const none = await runDoctor(cfgFor("http://x"), { ...base, fetch: async () => resp(200) });
  assert.equal(get(none, /Backup provider/).level, "warn");
});

test("duplicate and conflicting .env settings are caught (the bug we hit)", () => {
  const dir = mkdtempSync(join(tmpdir(), "brute-env-"));
  const a = join(dir, "a.env");
  const b = join(dir, "b.env");
  writeFileSync(a, "PROVIDER=Groq\nAPI_KEY=gsk_1\n\nPROVIDER = OpenRouter\nAPI_KEY = sk-or-1\n");
  writeFileSync(b, "PROVIDER=gemini\nAPI_KEY=AIza\n");
  const p = envProblems([a, b]);
  assert.ok(p.some((x) => /PROVIDER is set twice/.test(x)));
  assert.ok(p.some((x) => /API_KEY is set twice/.test(x)));
  assert.ok(p.some((x) => /differs between/.test(x)));
  assert.deepEqual(envProblems([join(dir, "missing.env")]), []);
});

test("report never contains the API key and ends with a verdict", async () => {
  const cfg = cfgFor("http://x", { apiKey: "SECRET-KEY-123" });
  const text = formatDoctor(await runDoctor(cfg, { ...base, fetch: async () => resp(401) }));
  assert.ok(!text.includes("SECRET-KEY-123"));
  assert.match(text, /problem\(s\) to fix\.$/);
});

test("WhatsApp and Telegram states", async () => {
  const f = async (u: string) => (u.includes("api.telegram.org") ? resp(200, { ok: true }) : resp(200));
  const cfg = cfgFor("http://x", { telegramToken: "123:abc" });
  let cs = await runDoctor(cfg, { ...base, fetch: f, wa: { status: "open", hasSession: true }, telegram: { paired: false, ready: false } });
  assert.equal(get(cs, /WhatsApp/).level, "ok");
  assert.match(get(cs, /Telegram/).detail, /no chat is paired/);
  cs = await runDoctor(cfg, { ...base, fetch: async (u: string) => (u.includes("telegram") ? resp(401) : resp(200)), wa: { status: "closed", hasSession: true } });
  assert.equal(get(cs, /Telegram/).level, "fail");
  assert.equal(get(cs, /WhatsApp/).level, "warn");
});

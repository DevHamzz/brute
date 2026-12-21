import assert from "node:assert/strict";
import { test } from "node:test";
import { isolateHome } from "../helpers.js";

isolateHome();
const { startDashboard, hostOk } = await import("../../src/channels/dashboard.js");

const state = () => ({
  time: new Date().toISOString(),
  status: ["Remote control: ON"],
  providers: [{ label: "Groq", ok: true, ms: 800 }],
  usage: { today: 1234, requests: 5, estimated: false, budget: 0, days: [{ date: "2026-12-20", total: 1234 }] },
  jobs: [{ name: "morning", type: "schedule", when: "daily 07:00", enabled: true, runs: 3 }],
  actions: [{ ts: "2026-12-20T07:00:00.000Z", channel: "terminal", tool: "<img src=x onerror=alert(1)>", decision: "approved", ok: true, ms: 5, summary: "{}" }],
});

async function up(over: any = {}) {
  const d = await startDashboard({ getState: state, port: 0, token: "tok-123", ...over });
  const port = (d.server.address() as any).port;
  const get = (path: string, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}${path}`, { redirect: "manual", headers });
  return { d, get, port };
}

test("no token = locked; the right link sets an HttpOnly cookie and then works; the token is not left in the URL", async () => {
  const { d, get } = await up();
  try {
    assert.equal((await get("/")).status, 401);
    assert.equal((await get("/api/state")).status, 401);
    const r = await get("/?t=tok-123");
    assert.equal(r.status, 302);
    assert.equal(r.headers.get("location"), "/");
    const cookie = r.headers.get("set-cookie")!;
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    const c = cookie.split(";")[0];
    const api = await get("/api/state", { cookie: c });
    assert.equal(api.status, 200);
    const j = await api.json();
    assert.equal(j.jobs[0].name, "morning");
    const page = await get("/", { cookie: c });
    assert.equal(page.status, 200);
    const csp = page.headers.get("content-security-policy")!;
    assert.match(csp, /default-src 'none'/);
    assert.match(csp, /script-src 'nonce-/);
    assert.equal(page.headers.get("cache-control"), "no-store");
    const html = await page.text();
    assert.ok(!html.includes("tok-123"), "the token is never written into the page");
    assert.ok(!html.includes("innerHTML"), "page builds from text nodes only, so audit text can't inject markup");
  } finally {
    await d.stop();
  }
});

test("a wrong cookie or token is refused, and repeated wrong guesses lock the door", async () => {
  const { d, get } = await up();
  try {
    assert.equal((await get("/api/state", { cookie: "brute_dash=nope" })).status, 401);
    for (let i = 0; i < 8; i++) assert.equal((await get("/?t=guess" + i)).status, 401);
    assert.equal((await get("/?t=tok-123")).status, 429, "even the right token waits during lockout");
  } finally {
    await d.stop();
  }
});

test("read-only: other methods refused; other hostnames refused (DNS rebinding)", async () => {
  const { d, get, port } = await up();
  try {
    const post = await fetch(`http://127.0.0.1:${port}/api/state`, { method: "POST" });
    assert.equal(post.status, 405);
    const evil = await new Promise<number>((resolve, reject) => {
      import("node:http").then(({ request }) => {
        const r = request({ host: "127.0.0.1", port, path: "/", headers: { Host: "evil.example.com" } }, (res) => resolve(res.statusCode!));
        r.on("error", reject);
        r.end();
      });
    });
    assert.equal(evil, 403);
    assert.equal(hostOk("localhost:4317"), true);
    assert.equal(hostOk("192.168.1.20:4317"), true);
    assert.equal(hostOk("attacker.com"), false);
    assert.equal(hostOk(undefined), false);
    assert.equal((await get("/nope", { cookie: "brute_dash=x" })).status, 401);
  } finally {
    await d.stop();
  }
});

test("default binds to this computer only; token is random when not given", async () => {
  const { d } = await up({ token: undefined });
  try {
    assert.equal((d.server.address() as any).address, "127.0.0.1");
    assert.ok(d.token.length >= 20);
    assert.match(d.url, /^http:\/\/127\.0\.0\.1:\d+\/\?t=/);
  } finally {
    await d.stop();
  }
});

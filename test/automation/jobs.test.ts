import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { isolateHome, resetState } from "../helpers.js";

const home = isolateHome();
const J = await import("../../src/automation/jobs.js");
const { dataDir } = await import("../../src/config/paths.js");
dataDir();
beforeEach(() => resetState(home));

const NOW = new Date(2026, 11, 18, 12, 0, 0); // Fri 18 Dec 2026 12:00 local

test("parseWhen: daily, weekdays, weekends, day lists, am/pm", () => {
  assert.deepEqual(J.parseWhen("daily 07:00", NOW), { kind: "daily", time: "07:00", days: undefined });
  assert.deepEqual(J.parseWhen("weekdays 8am", NOW), { kind: "daily", time: "08:00", days: [1, 2, 3, 4, 5] });
  assert.deepEqual(J.parseWhen("weekends 10:30pm", NOW), { kind: "daily", time: "22:30", days: [0, 6] });
  assert.deepEqual(J.parseWhen("mon,wed 18:00", NOW), { kind: "daily", time: "18:00", days: [1, 3] });
  assert.equal((J.parseWhen("daily 12am", NOW) as any).time, "00:00");
  assert.equal((J.parseWhen("daily 12pm", NOW) as any).time, "12:00");
});

test("parseWhen: every, in, at", () => {
  assert.deepEqual(J.parseWhen("every 30m", NOW), { kind: "every", minutes: 30 });
  assert.deepEqual(J.parseWhen("every 2h", NOW), { kind: "every", minutes: 120 });
  assert.equal((J.parseWhen("in 10m", NOW) as any).at, new Date(NOW.getTime() + 600_000).toISOString());
  const at: any = J.parseWhen("at 2026-12-25 09:00", NOW);
  assert.equal(new Date(at.at).getTime(), new Date(2026, 11, 25, 9, 0).getTime());
});

test("parseWhen rejects nonsense, ambiguous, impossible and past times", () => {
  for (const bad of ["", "whenever", "daily 25:00", "daily 7", "daily 13pm", "every 0m", "at 2026-02-31 10:00", "at 2020-01-01 10:00"]) {
    assert.throws(() => J.parseWhen(bad, NOW), undefined, bad);
  }
});

test("nextRunAfter", () => {
  const d = J.nextRunAfter({ kind: "daily", time: "07:00" }, NOW)!;
  assert.equal(d.getTime(), new Date(2026, 11, 19, 7, 0).getTime()); // already past 07:00 today
  const later = J.nextRunAfter({ kind: "daily", time: "13:00" }, NOW)!;
  assert.equal(later.getTime(), new Date(2026, 11, 18, 13, 0).getTime());
  const wk = J.nextRunAfter({ kind: "daily", time: "09:00", days: [1] }, NOW)!; // Monday
  assert.equal(wk.getTime(), new Date(2026, 11, 21, 9, 0).getTime());
  assert.equal(J.nextRunAfter({ kind: "once", at: new Date(NOW.getTime() - 1).toISOString() }, NOW), null);
  assert.equal(J.nextRunAfter({ kind: "every", minutes: 5 }, NOW)!.getTime(), NOW.getTime() + 300_000);
});

test("describeSchedule is readable", () => {
  assert.equal(J.describeSchedule({ kind: "every", minutes: 120 }), "every 2h");
  assert.equal(J.describeSchedule({ kind: "daily", time: "08:00", days: [1, 2, 3, 4, 5] }), "weekdays at 08:00");
  assert.equal(J.describeSchedule({ kind: "daily", time: "18:00", days: [1, 3] }), "mon,wed at 18:00");
});

const trig = (o: any = {}) => ({ type: "trigger", id: "1", name: "t", prompt: "p", allowTools: [], enabled: true, createdAt: "", runs: 0, contains: [], cooldownMinutes: 5, ...o });
const msg = (o: any = {}) => ({ jid: "2348012345678@s.whatsapp.net", chatName: "Mum", sender: "Mum", text: "hello", fromMe: false, isGroup: false, ...o });

test("matchesTrigger: from, contains, own messages, empty filter", () => {
  assert.equal(J.matchesTrigger(trig({ from: "mum" }), msg()), true);
  assert.equal(J.matchesTrigger(trig({ from: "dad" }), msg()), false);
  assert.equal(J.matchesTrigger(trig({ from: "+234 801 234 5678" }), msg()), true);
  assert.equal(J.matchesTrigger(trig({ from: "123" }), msg({ chatName: "x", sender: "x" })), false); // too-short digit fragment
  assert.equal(J.matchesTrigger(trig({ contains: ["URGENT"] }), msg({ text: "this is urgent!" })), true);
  assert.equal(J.matchesTrigger(trig({ contains: ["urgent"] }), msg()), false);
  assert.equal(J.matchesTrigger(trig({ contains: ["hello"] }), msg({ fromMe: true })), false);
  assert.equal(J.matchesTrigger(trig(), msg()), false, "a trigger with no filter must never fire on everything");
});

test("JobStore: add, get, duplicate, update, remove, limits, bad names", () => {
  const s = new J.JobStore();
  const j = s.add({ type: "schedule", name: "brief", prompt: "x", allowTools: [], schedule: { kind: "every", minutes: 5 } } as any);
  assert.equal(j.enabled, true);
  assert.equal(s.get("Brief")?.id, j.id);
  assert.throws(() => s.add({ type: "schedule", name: "brief", prompt: "y", allowTools: [], schedule: { kind: "every", minutes: 5 } } as any), /already exists/);
  s.update("brief", { runs: 3 });
  assert.equal(s.list()[0].runs, 3);
  assert.equal(s.remove("brief"), true);
  assert.equal(s.remove("brief"), false);
  assert.throws(() => J.slugName("!!!"));
  assert.equal(J.slugName("Morning Brief!"), "morning-brief");
  for (let i = 0; i < 50; i++) s.add({ type: "schedule", name: `j${i}`, prompt: "x", allowTools: [], schedule: { kind: "every", minutes: 5 } } as any);
  assert.throws(() => s.add({ type: "schedule", name: "extra", prompt: "x", allowTools: [], schedule: { kind: "every", minutes: 5 } } as any), /Too many/);
});

function setup(nowRef: { t: Date }) {
  const store = new J.JobStore();
  const ran: string[] = [];
  const logs: string[] = [];
  const sch = new J.Scheduler({ store, run: async (j) => void ran.push(j.name), log: (m) => logs.push(m), now: () => nowRef.t });
  return { store, ran, logs, sch };
}
const tick = () => new Promise((r) => setTimeout(r, 10));

test("Scheduler: fires due jobs once, then moves nextRun forward", async () => {
  const now = { t: new Date(NOW) };
  const { store, ran, sch } = setup(now);
  store.add({ type: "schedule", name: "a", prompt: "x", allowTools: [], schedule: { kind: "every", minutes: 10 }, nextRun: new Date(NOW.getTime() - 1000).toISOString() } as any);
  await sch.tick();
  await sch.tick();
  await tick();
  assert.deepEqual(ran, ["a"]);
  assert.equal(new Date((store.get("a") as any).nextRun).getTime(), NOW.getTime() + 600_000);
  assert.ok(store.get("a")!.lastRun);
});

test("Scheduler: a once-job disables itself after firing", async () => {
  const now = { t: new Date(NOW) };
  const { store, ran, sch } = setup(now);
  store.add({ type: "schedule", name: "o", prompt: "x", allowTools: [], schedule: { kind: "once", at: new Date(NOW.getTime() - 5000).toISOString() }, nextRun: new Date(NOW.getTime() - 5000).toISOString() } as any);
  await sch.tick();
  await tick();
  assert.deepEqual(ran, ["o"]);
  assert.equal(store.get("o")!.enabled, false);
});

test("Scheduler: runs missed for longer than the grace period are skipped, not run late", async () => {
  const now = { t: new Date(NOW) };
  const { store, ran, logs, sch } = setup(now);
  store.add({ type: "schedule", name: "old", prompt: "x", allowTools: [], schedule: { kind: "daily", time: "07:00" }, nextRun: new Date(NOW.getTime() - 3 * 3600_000).toISOString() } as any);
  await sch.tick();
  await tick();
  assert.deepEqual(ran, []);
  assert.match(logs[0], /Skipped "old"/);
  assert.equal(new Date((store.get("old") as any).nextRun).getTime(), new Date(2026, 11, 19, 7, 0).getTime());
});

test("Scheduler: disabled jobs never run; a job that is still running is not started twice", async () => {
  const now = { t: new Date(NOW) };
  const store = new J.JobStore();
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let count = 0;
  const sch = new J.Scheduler({ store, run: async () => { count++; await gate; }, log: () => {}, now: () => now.t });
  store.add({ type: "schedule", name: "slow", prompt: "x", allowTools: [], schedule: { kind: "every", minutes: 1 }, nextRun: new Date(NOW.getTime() - 1).toISOString() } as any);
  store.add({ type: "schedule", name: "off", prompt: "x", allowTools: [], schedule: { kind: "every", minutes: 1 }, nextRun: new Date(NOW.getTime() - 1).toISOString() } as any);
  store.update("off", { enabled: false });
  await sch.tick();
  now.t = new Date(NOW.getTime() + 61_000);
  await sch.tick();
  await tick();
  assert.equal(count, 1);
  release();
});

test("Scheduler: triggers honour the cooldown and ignore the owner's own messages", async () => {
  const now = { t: new Date(NOW) };
  const { store, ran, sch } = setup(now);
  store.add({ type: "trigger", name: "tr", prompt: "x", allowTools: [], contains: ["help"], cooldownMinutes: 5 } as any);
  sch.onMessage(msg({ text: "help me" }));
  await tick();
  sch.onMessage(msg({ text: "help again" }));
  await tick();
  assert.deepEqual(ran, ["tr"]);
  now.t = new Date(NOW.getTime() + 6 * 60_000);
  sch.onMessage(msg({ text: "help" }));
  sch.onMessage(msg({ text: "help", fromMe: true }));
  await tick();
  assert.deepEqual(ran, ["tr", "tr"]);
});

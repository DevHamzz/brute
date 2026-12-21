import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sharp from "sharp";
import { cfgFor, isolateHome, mockLlm } from "../helpers.js";

isolateHome();
const V = await import("../../src/platform/vision.js");

const screen = (w: number, h: number) =>
  sharp({ create: { width: w, height: h, channels: 3, background: "#224488" } }).png().toBuffer();

test("annotate: big screen is shrunk, with a grid step in real pixels", async () => {
  const a = await V.annotate(await screen(3840, 2160));
  assert.ok(a.outWidth <= 1568 && a.outHeight <= 1100);
  assert.equal(a.screenWidth, 3840);
  assert.ok(a.scale < 1);
  assert.ok(Math.abs(a.step * a.scale - 130) < 130, "grid lines should be roughly 130 image px apart");
  const m = await sharp(a.jpeg).metadata();
  assert.equal(m.width, a.outWidth);
});

test("annotate: small screen is not enlarged", async () => {
  const a = await V.annotate(await screen(800, 600));
  assert.equal(a.scale, 1);
  assert.equal(a.outWidth, 800);
});

test("annotate: region zooms in (max 3x), clamps to the screen, keeps real coordinates", async () => {
  const a = await V.annotate(await screen(1920, 1080), { region: { x: 1800, y: 1000, width: 500, height: 500 } });
  assert.deepEqual(a.region, { x: 1800, y: 1000, width: 120, height: 80 });
  assert.equal(a.scale, 3);
  const b = await V.annotate(await screen(1920, 1080), { region: { x: -50, y: -50, width: 1, height: 1 } });
  assert.deepEqual(b.region, { x: 0, y: 0, width: 16, height: 16 });
});

test("annotate: grid can be turned off (image differs)", async () => {
  const png = await screen(1000, 700);
  const g = await V.annotate(png);
  const n = await V.annotate(png, { grid: false });
  assert.notDeepEqual(g.jpeg, n.jpeg);
});

test("annotate: the grid is actually drawn (red lines present)", async () => {
  const a = await V.annotate(await screen(1000, 700));
  const { data, info } = await sharp(a.jpeg).raw().toBuffer({ resolveWithObject: true });
  let reddish = 0;
  for (let i = 0; i < data.length; i += info.channels) if (data[i] > 110 && data[i] > data[i + 2] + 40) reddish++;
  assert.ok(reddish > 500, `expected visible grid pixels, got ${reddish}`);
});

test("niceStep picks round numbers", () => {
  assert.equal(V.niceStep(130), 200);
  assert.equal(V.niceStep(40), 50);
  assert.equal(V.niceStep(99999), 1000);
});

test("captureScreenPng honours BRUTE_FAKE_SCREEN", async () => {
  const dir = mkdtempSync(join(tmpdir(), "brute-shot-"));
  const f = join(dir, "s.png");
  writeFileSync(f, await screen(64, 48));
  process.env.BRUTE_FAKE_SCREEN = f;
  const png = await V.captureScreenPng();
  assert.equal((await sharp(png).metadata()).width, 64);
  delete process.env.BRUTE_FAKE_SCREEN;
});

test("describeImage sends the image + question to the vision model and returns its answer", async () => {
  const llm = await mockLlm(() => ({ content: "Button 'Save' at (120, 40)" }));
  const out = await V.describeImage(cfgFor(llm.baseURL, { visionModel: "vis-1" }), "QUJD", "where is save?");
  assert.match(out, /Save/);
  const body = llm.requests[0];
  assert.equal(body.model, "vis-1");
  assert.equal(body.messages[1].content[0].text, "where is save?");
  assert.match(body.messages[1].content[1].image_url.url, /^data:image\/jpeg;base64,QUJD/);
  await llm.close();
});

test("describeImage throws when the model returns nothing", async () => {
  const llm = await mockLlm(() => ({ content: "" }));
  await assert.rejects(V.describeImage(cfgFor(llm.baseURL), "QUJD", "q"), /returned nothing/);
  await llm.close();
});

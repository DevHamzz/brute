import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type BrowserContext, type Page } from "playwright-core";
import { str, type Tool } from "./types.js";

/**
 * Real-browser control using the Edge or Chrome that is already installed (no extra download).
 * BRUTE uses its own profile (~/.brute/browser-profile): sign in to a site once and it stays signed in.
 * Env: BRUTE_BROWSER=msedge|chrome   BRUTE_HEADLESS=1
 */
let ctx: BrowserContext | undefined;
let page: Page | undefined;

async function getPage(): Promise<Page> {
  if (page && !page.isClosed()) return page;
  if (!ctx) {
    const dir = join(homedir(), ".brute", "browser-profile");
    mkdirSync(dir, { recursive: true });
    const channels = process.env.BRUTE_BROWSER ? [process.env.BRUTE_BROWSER] : ["msedge", "chrome"];
    let lastErr: unknown;
    for (const channel of channels) {
      try {
        ctx = await chromium.launchPersistentContext(dir, {
          channel,
          headless: process.env.BRUTE_HEADLESS === "1",
          viewport: { width: 1280, height: 800 },
          // Only needed when running as root inside a container.
          args: process.env.BRUTE_NO_SANDBOX === "1" ? ["--no-sandbox"] : [],
        });
        break;
      } catch (e) {
        lastErr = e;
      }
    }
    if (!ctx) {
      throw new Error(
        `Could not launch Edge or Chrome (${(lastErr as Error)?.message?.split("\n")[0] ?? "unknown error"}). Install one, or set BRUTE_BROWSER=chrome|msedge.`,
      );
    }
    ctx.on("close", () => {
      ctx = undefined;
      page = undefined;
    });
  }
  page = ctx.pages()[0] ?? (await ctx.newPage());
  return page;
}

export async function closeBrowser(): Promise<void> {
  const c = ctx;
  ctx = undefined;
  page = undefined;
  if (c) await c.close();
}

async function settle(p: Page) {
  await p.waitForLoadState("domcontentloaded", { timeout: 10_000 }).catch(() => {});
  await p.waitForTimeout(600);
}

// Shipped to the page as a plain string. Passing a TypeScript function to page.evaluate breaks
// when a transpiler (tsx, esbuild keepNames) injects helpers like __name that don't exist in the page.
const SNAPSHOT_JS = `(() => {
  document.querySelectorAll("[data-brute]").forEach(function (e) { e.removeAttribute("data-brute"); });
  var selector = 'a[href],button,input,textarea,select,summary,[role="button"],[role="link"],[role="tab"],[role="menuitem"],[role="checkbox"],[contenteditable=""],[contenteditable="true"]';
  function visible(el) {
    var r = el.getBoundingClientRect();
    var s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== "hidden" && s.display !== "none";
  }
  var els = Array.prototype.slice.call(document.querySelectorAll(selector)).filter(visible).slice(0, 80);
  var items = els.map(function (el, i) {
    el.setAttribute("data-brute", String(i + 1));
    var label = (el.innerText || el.value || el.placeholder || el.getAttribute("aria-label") || el.title || "")
      .trim().replace(/\\s+/g, " ").slice(0, 70);
    var kind = el.tagName.toLowerCase() + (el.type && el.tagName === "INPUT" ? "(" + el.type + ")" : "");
    var href = el.tagName === "A" && el.href ? " -> " + el.href.slice(0, 90) : "";
    return "[" + (i + 1) + "] " + kind + " " + label + href;
  });
  var text = ((document.body && document.body.innerText) || "").replace(/\\n{3,}/g, "\\n\\n").slice(0, 3500);
  return { url: location.href, title: document.title, items: items, text: text };
})()`;

/** Describe the page: URL, title, numbered interactive elements, and visible text. */
async function snapshot(p: Page): Promise<string> {
  const snap = (await p.evaluate(SNAPSHOT_JS)) as { url: string; title: string; items: string[]; text: string };
  return [
    `URL: ${snap.url}`,
    `Title: ${snap.title}`,
    "",
    "INTERACTIVE ELEMENTS (use the number as `ref`):",
    snap.items.join("\n") || "(none)",
    "",
    "PAGE TEXT:",
    snap.text || "(empty)",
  ].join("\n");
}

const refProp = { ref: { type: "number", description: "Element number from the latest snapshot" } };

export const browserTools: Tool[] = [
  {
    name: "browser_open",
    description:
      "Open a URL in a real browser window and return a snapshot (numbered clickable elements + page text). Use for any task on a website: shopping, forms, booking, email, social media, research.",
    parameters: {
      type: "object",
      properties: { url: { type: "string" } },
      required: ["url"],
    },
    async run(a) {
      const p = await getPage();
      let url = str(a, "url");
      if (!/^[a-z]+:\/\//i.test(url)) url = "https://" + url;
      await p.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await settle(p);
      return snapshot(p);
    },
  },
  {
    name: "browser_snapshot",
    description: "Re-read the current page: numbered clickable elements and visible text.",
    parameters: { type: "object", properties: {} },
    async run() {
      return snapshot(await getPage());
    },
  },
  {
    name: "browser_click",
    description: "Click an element by its number from the latest snapshot. Returns a fresh snapshot.",
    parameters: { type: "object", properties: refProp, required: ["ref"] },
    dangerous: true,
    describe: (a) => `BROWSER: click element [${a?.ref}] on the current page`,
    async run(a) {
      const p = await getPage();
      await p.locator(`[data-brute="${Number(a?.ref)}"]`).first().click({ timeout: 8000 });
      await settle(p);
      return snapshot(p);
    },
  },
  {
    name: "browser_type",
    description: "Type text into an input by its snapshot number. Set submit=true to press Enter afterwards.",
    parameters: {
      type: "object",
      properties: {
        ...refProp,
        text: { type: "string" },
        submit: { type: "boolean" },
      },
      required: ["ref", "text"],
    },
    dangerous: true,
    describe: (a) => `BROWSER: type "${String(a?.text).slice(0, 80)}" into element [${a?.ref}]${a?.submit ? " and press Enter" : ""}`,
    async run(a) {
      const p = await getPage();
      const loc = p.locator(`[data-brute="${Number(a?.ref)}"]`).first();
      await loc.fill(str(a, "text"), { timeout: 8000 });
      if (a?.submit) await loc.press("Enter");
      await settle(p);
      return snapshot(p);
    },
  },
  {
    name: "browser_press",
    description: "Press a keyboard key in the page (Enter, Tab, Escape, ArrowDown, PageDown, Control+A ...).",
    parameters: {
      type: "object",
      properties: { key: { type: "string" } },
      required: ["key"],
    },
    dangerous: true,
    describe: (a) => `BROWSER: press key ${a?.key}`,
    async run(a) {
      const p = await getPage();
      await p.keyboard.press(str(a, "key"));
      await settle(p);
      return snapshot(p);
    },
  },
  {
    name: "browser_scroll",
    description: "Scroll the page up or down, then return a snapshot.",
    parameters: {
      type: "object",
      properties: { direction: { type: "string", enum: ["down", "up"] } },
    },
    async run(a) {
      const p = await getPage();
      await p.mouse.wheel(0, a?.direction === "up" ? -700 : 700);
      await p.waitForTimeout(400);
      return snapshot(p);
    },
  },
  {
    name: "browser_screenshot",
    description: "Save a screenshot of the current page to ~/Pictures/brute and return the path.",
    parameters: { type: "object", properties: {} },
    async run() {
      const p = await getPage();
      const dir = join(homedir(), "Pictures", "brute");
      mkdirSync(dir, { recursive: true });
      const out = join(dir, `page-${new Date().toISOString().replace(/[:.]/g, "-")}.png`);
      await p.screenshot({ path: out });
      return `Saved ${out}`;
    },
  },
  {
    name: "browser_close",
    description: "Close the browser window.",
    parameters: { type: "object", properties: {} },
    async run() {
      await closeBrowser();
      return "Browser closed.";
    },
  },
];

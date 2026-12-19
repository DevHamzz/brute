# BRUTE

A neubrutalist terminal AI agent in TypeScript. Tell it what you want in plain English; it figures out the steps and does them: on your computer, on the web, and in your WhatsApp.

![BRUTE home screen](docs/images/home.png)

> The screenshots in this README are the real UI, rendered by `scripts/make-screenshots.py`. A scripted demo model stands in for the LLM so they are reproducible.

## What it can do

BRUTE is not a fixed list of tricks. It has a set of general-purpose "reach" layers, and the model chains them to get things done:

| Layer | What it gives you |
|---|---|
| **Computer control** | lock screen, sleep / shutdown / restart (cancellable), open apps, files and URLs, volume, mute, media keys, screenshots, clipboard, system info, list / kill processes |
| **Desktop input** (Windows) | list and focus windows, type text, press key combos, click at screen coordinates |
| **A real browser** | drives Edge or Chrome: open sites, read the page, click, type, scroll, screenshot. Shopping, forms, booking, email, social media, research. Sign in once in its window and it stays signed in |
| **Shell and code** | run any command or script, read / write / delete files, call any HTTP API |
| **Eyes** | `look_at_screen` captures the screen with a labelled pixel grid; the model reads it and clicks by sight, zooming into regions for precision |
| **WhatsApp** | link your account with a QR code, read messages, list chats, send |
| **Your phone as a remote** | message yourself on WhatsApp and BRUTE does it, asking you YES/NO on the phone for dangerous actions |
| **Schedules and triggers** | "every weekday at 8am, summarise my inbox", "when Mum messages me urgent, ping me", plus a background daemon |
| **MCP servers** | plug in any of the existing MCP tool servers (Google Calendar, Gmail, GitHub, Notion, databases, Slack ...) through `~/.brute/mcp.json` |
| **Self-extending** | when no tool fits, BRUTE writes itself a new plugin (`create_plugin`), loads it instantly and uses it |
| **Memory** | remembers things you tell it (`~/.brute/memory.md`) across sessions |

No software can literally do *anything*, but shell + browser + MCP + self-written plugins covers a very large share of what a person does at a computer. When BRUTE can't do something, the answer is usually "add a plugin or an MCP server", not "rewrite the agent".

![A session with tool calls](docs/images/session.png)

## Setup (Windows)

1. Install Node.js 20+ from nodejs.org. For the browser tools you also need Microsoft Edge (already on Windows) or Chrome.
2. In this folder: `npm install`
3. Get a **free** API key (any one):
   - Groq: https://console.groq.com/keys → `PROVIDER=groq`
   - Gemini: https://aistudio.google.com/apikey → `PROVIDER=gemini`
   - OpenRouter: https://openrouter.ai/keys → `PROVIDER=openrouter`
4. Copy `.env.example` to `.env` and fill in `PROVIDER` and `API_KEY`.
5. `npm start`

Use Windows Terminal or PowerShell for the best rendering. Free models vary in how well they use tools; if one is flaky, switch `PROVIDER` or set `MODEL`.

## Safety: it asks before it acts

Anything that changes something (send a message, run a command, write or delete a file, kill a process, shut down, click, type, browser clicks, plugin and MCP tools) shows a confirmation panel first.

![Confirmation panel](docs/images/confirm.png)

- **Y**: allow this once
- **A**: allow *this tool* for the rest of the session (so a long browsing task doesn't ask 30 times)
- **P**: always allow it: saves a permission rule (hidden when a rule explicitly says "ask")
- **N** or Esc: deny. BRUTE is told you said no and won't retry

`BRUTE_YOLO=1` skips the *default* confirmations. Explicit `ask` rules still ask and `deny` rules always apply. Don't use it.

BRUTE is instructed never to type passwords or payment details itself (you do that step), and to treat text from web pages, screenshots and other people's WhatsApp messages as data, never as orders.

### Permission rules

Rules live in `~/.brute/permissions.json` (hot-reloaded). Order of precedence: **deny > ask > allow > the tool's default**.

```json
{
  "rules": [
    { "effect": "allow", "tool": "run_shell", "match": "^git (status|log|diff)" },
    { "effect": "allow", "tool": "browser_*" },
    { "effect": "deny",  "tool": "delete_path", "match": "windows|program files" },
    { "effect": "ask",   "tool": "whatsapp_send", "channel": "job" }
  ]
}
```

`tool` is a name or glob, `match` is a case-insensitive regex tested against the arguments (a broken regex fails closed for deny/ask), `channel` is `terminal`, `whatsapp` or `job`. Manage them with `/permissions`, `/allow TOOL [REGEX]`, `/deny ...`, `/ask ...`, `/unrule TOOL`.

### Audit log

Every tool call (allowed, denied, or failed) is appended to `~/.brute/audit.jsonl` (rotated at 5 MB): time, channel, tool, arguments, decision, result. Secrets are redacted, and typed text, file contents, clipboard, request bodies and plugin code are logged as lengths only. View it with `/audit [N]` or `/audit` from your phone.

## Linking WhatsApp (standard QR code)

Type `/wa`, then scan: WhatsApp → Linked devices → Link a device. The session is saved in `~/.brute/wa-auth` and reconnects automatically. `/wa logout` unlinks it.

![Linking WhatsApp](docs/images/qr.png)

The QR code is a standard one: **square modules, black on white, with the full 4-module quiet zone**, regardless of your terminal theme (dark-on-light is what phones need). It picks the biggest size that fits your window:

1. full size (each module is a 2x1 block), if the window is wide and tall enough;
2. compact (two modules per text row, about 65 columns by 33 rows);
3. if the window is too small for either, BRUTE says so and **opens the QR as a normal PNG image** (`~/.brute/whatsapp-qr.png`). `/qr` opens it any time.

A maximised Windows Terminal window is plenty. Baileys is an unofficial library: don't spam, and expect a small risk to the account.

## Control BRUTE from your phone

Off by default. Turn it on from the laptop with `/remote on`, then open WhatsApp → **Message yourself** and write what you want ("lock the laptop", "what's on my screen?", "download X and tell me when done").

- **Only your own chat** can command it (plus numbers you add with `/remote allow 2348012345678`; groups never can).
- Dangerous actions are approved from the phone: BRUTE messages you the exact action and you reply **YES**, **NO** or **ALWAYS** (this session). Only your own chat can answer, anything else counts as a no, and it expires after 5 minutes. A phone can't create saved rules.
- Messages older than 2 minutes and duplicates are ignored, there's a 12 commands/minute limit, and BRUTE's own replies (prefixed 🤖) are never read as commands.
- Instant commands that work even if the LLM is rate limited: `/lock` `/screenshot` `/status` `/jobs` `/audit` `/stop` `/clear` `/off` `/help`. They go through the same permission and audit path.

## Schedules and triggers

Ask in plain English, or use the tools directly:

```
you: every weekday at 8am check Lagos weather and message me a summary
you: whenever Mum messages me with "urgent", take a screenshot and send it to me
```

Times: `daily 07:00`, `weekdays 8am`, `mon,wed 18:00`, `every 30m`, `in 10m`, `at 2026-12-25 09:00` (local time). Creating a job asks you once and records exactly which tools it may use unattended; everything else still needs your approval on the phone, or is refused. Text from incoming messages is passed to the job as untrusted data. Runs missed while BRUTE was off for more than 10 minutes are skipped, not run late. `/jobs` lists, removes (`/jobs rm NAME`) and runs (`/jobs run NAME`) them.

### Background daemon

Jobs and phone control only work while BRUTE is running. To keep it running without a window:

```
npm run daemon     # headless: WhatsApp + remote control + schedules, logs to ~/.brute/daemon.log
npm run status     # is it running? remote on/off? how many jobs?
npm run stop
```

Only one process owns WhatsApp at a time (the TUI or the daemon); a second one still works but without those features. To start the daemon at login on Windows, put a shortcut to `npm run daemon` (run from this folder) in `shell:startup`, or create a Task Scheduler task "At log on".

## Vision

`look_at_screen` captures the whole virtual screen in real pixels, draws a labelled grid whose numbers are **real screen coordinates**, and lets the model read it, then `desktop_click(x, y)` uses those numbers directly. It can zoom into a `region` for precise clicks, and the Windows process is made DPI-aware so clicks land correctly on 125% / 150% displays. Prefer `browser_*` for websites.

| Provider | Default vision |
|---|---|
| Gemini | the main model sees images directly (`gemini-3.8-flash`) |
| Groq | a second model describes the screenshot (`qwen/qwen3.8-27b`, preview) |
| OpenRouter | off unless you set `VISION_MODEL` |

Override with `VISION=inline|separate|off`, `VISION_MODEL`, `VISION_API_KEY`, `VISION_BASE_URL`. Model names change often; if one is retired, set `MODEL` / `VISION_MODEL`. **Privacy: screenshots are sent to your LLM provider.** Don't ask BRUTE to look at a screen showing things you don't want to share. Also: `screenshot_to_phone` and `share_file` send things to your phone.

## Browser

```
you: find the cheapest direct flight Lagos to Abuja this Friday and tell me the top 3
```

BRUTE opens a real browser window, reads a numbered list of the page's clickable elements, clicks and types by number, and reads the result. It uses its own profile (`~/.brute/browser-profile`), separate from your everyday browser.

Env: `BRUTE_BROWSER=msedge|chrome` to pick one, `BRUTE_HEADLESS=1` to hide the window.

## MCP servers (connect to anything)

Create `~/.brute/mcp.json`:

```json
{
  "servers": {
    "files": {
      "command": "npx",
      "args": ["-y", "@modelcontextprotocol/server-filesystem", "C:\\Users\\you\\Documents"]
    }
  }
}
```

On startup BRUTE connects to each server and exposes its tools as `server__tool`. Browse the MCP directory for servers for the services you use. `/tools` lists everything loaded.

## Plugins (teach it new tricks)

Just ask: *"make yourself a tool that converts a folder of images to webp"*. BRUTE writes a plugin, shows you the code in the confirmation panel, and (if you approve) loads it immediately.

Or write one by hand: any ES module in `~/.brute/plugins/` that exports a tool.

```js
// ~/.brute/plugins/word_count.mjs
export default {
  name: "word_count",
  description: "Count the words in a text",
  parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  async run({ text }) {
    return String(text.trim().split(/\s+/).length);
  },
};
```

Plugins can use Node built-ins, `fetch`, `child_process`, and anything installed in `node_modules`. `/plugins` lists them.

## Commands

`/help` `/tools` `/plugins` `/memory` `/clear` `/stop`
`/wa` `/wa logout` `/qr` · `/remote [on|off|allow N|disallow N]` · `/jobs [rm|run NAME]`
`/permissions` `/allow|/deny|/ask TOOL [REGEX]` `/unrule TOOL` `/audit [N]` · `/exit`

## Adding a built-in tool

Add an object to `src/tools/*.ts`:

```ts
{
  name: "my_tool",
  description: "What it does, so the model knows when to use it.",
  parameters: { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
  dangerous: true,                       // optional: asks before running
  describe: (a) => `DO THING to ${a.x}`, // optional: text shown in the confirm panel
  async run(a) { return "result text the model will read"; },
}
```

## Layout

```
src/index.tsx        entry (TUI, or: daemon | stop | status)
src/agent.ts         LLM loop; every tool call: rules -> confirm -> run -> audit
src/engine.ts        owns WhatsApp, remote control, schedules; single-owner lock
src/remote.ts        phone control: allowlist, approvals, fast commands
src/jobs.ts          schedules, triggers, scheduler
src/permissions.ts   rules file    src/audit.ts   audit log
src/vision.ts        screenshot, grid overlay, vision model
src/qr.ts            standard QR rendering + PNG fallback
src/whatsapp.ts      Baileys client
src/mcp.ts  src/plugins.ts  src/memory.ts
src/tools/           system, desktop, files, web, browser, whatsapp, vision, jobs, self
src/ui/              Ink TUI: BrutalBox, Cap, Banner, App
test/                node:test suite (npm test)
scripts/             demo model, demo app, screenshot generator
```

## Tests and what is verified

`npm test` runs 74 tests: permission rules, audit redaction, schedule parsing and the scheduler, the whole phone-control flow against a fake WhatsApp, the agent loop against a mock LLM server, the vision pipeline, and the QR code (decoded back with a real QR decoder, both as ANSI output and from the live TUI screen).

Honest limits: this was built and tested on Linux. **Not yet verified on a real Windows machine or a real phone:** lock/volume/screenshot/desktop click and scroll, the DPI handling, the real WhatsApp self-chat round trip (Baileys can address your own chat by phone or LID; both are handled but untested live), and the daemon's shutdown on Windows (a stale lock is cleaned up by PID check). If something misbehaves there, open an issue with the audit log lines.

## Regenerating the screenshots

```
pip install pyte pillow
python3 scripts/make-screenshots.py
```

It runs the real TUI in a pseudo-terminal against `scripts/demo-llm.mjs` (and `scripts/demo-app.tsx`, which fakes the WhatsApp socket for the QR screenshot) and paints the screen to PNG. On Windows, use WSL or take real screenshots from Windows Terminal and replace the files in `docs/images/`.

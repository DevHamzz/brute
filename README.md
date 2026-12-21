# BRUTE

A neubrutalist terminal AI agent in TypeScript. Tell it what you want in plain English; it figures out the steps and does them: on your computer, on the web, in your WhatsApp and Telegram, and by voice.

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
| **Research** | `research` searches, opens several sites in parallel and answers with sources; `fetch_url` reads pages, PDFs and long articles |
| **Voice** | speak to it with `/talk` and it answers out loud; send voice notes from your phone (and get voice notes back with `/voice on`) |
| **Telegram** | a second, steadier phone remote with pairing, same approvals and rules as WhatsApp |
| **Several AI providers** | main + backups (Groq, Gemini, OpenRouter, DeepSeek); streaming answers; automatic failover when one is slow or down |
| **Plan, undo, history** | approve a plan once, `/undo` file changes, search what you asked before |
| **Dashboard and `/doctor`** | a read-only status page for your phone; one command that finds config mistakes |
| **Project mode** | a `BRUTE.md` in a folder tells it your stack and rules (only after you trust it) |
| **Schedules and triggers** | "every weekday at 8am, summarise my inbox", "when Mum messages me urgent, ping me", plus a background daemon |
| **MCP servers** | plug in any of the existing MCP tool servers (Google Calendar, Gmail, GitHub, Notion, databases, Slack ...) through `~/.brute/mcp.json` |
| **Self-extending** | when no tool fits, BRUTE writes itself a new plugin (`create_plugin`), loads it instantly and uses it |
| **Memory** | remembers things you tell it (`~/.brute/memory.md`) across sessions |

No software can literally do *anything*, but shell + browser + MCP + self-written plugins covers a very large share of what a person does at a computer. When BRUTE can't do something, the answer is usually "add a plugin or an MCP server", not "rewrite the agent".

![A session with tool calls](docs/images/session.png)

## Setup (Windows)

**Fast way:** `powershell -ExecutionPolicy Bypass -File .\install.ps1`. It installs Node if needed, runs `npm install`, asks for your free key (typed hidden), makes a `brute` command you can run in any folder, and can start the background daemon at login. `uninstall.ps1` reverses it. (Written for Windows 10/11; see the limits at the bottom.)

**By hand:**

1. Install Node.js 20+ from nodejs.org. For the browser tools you also need Microsoft Edge (already on Windows) or Chrome.
2. In this folder: `npm install`
3. Get an API key (any one is enough; two or more gives you automatic backup):
   - Groq (free tier): https://console.groq.com/keys → `PROVIDER=groq`
   - Gemini (free tier): https://aistudio.google.com/apikey → `PROVIDER=gemini`
   - OpenRouter (free `:free` models, limited per day): https://openrouter.ai/keys → `PROVIDER=openrouter`
   - DeepSeek (paid, very cheap, no free tier): https://platform.deepseek.com → `PROVIDER=deepseek`
4. Copy `.env.example` to `.env` and fill in `PROVIDER` and `API_KEY`. Example with a backup:
   ```
   PROVIDER=groq
   API_KEY=gsk_...
   OPENROUTER_API_KEY=sk-or-...
   ```
   BRUTE reads `.env` in the folder you run it from first (it wins), then `~/.brute/.env`. Each setting should appear once; if it is repeated, only the last line counts.
5. `npm start` (or just `brute` if you used the installer), then type `/doctor` to check everything.
6. Optional: for `/talk` and voice notes install **ffmpeg** (`winget install Gyan.FFmpeg`) and keep `STT=whisper` (needs a Groq key) or `STT=gemini`.

Use Windows Terminal or PowerShell for the best rendering. Free models vary in how well they use tools; if one is flaky, switch `PROVIDER` or set `MODEL`.

## Reliability: retries, backup model, router, usage

- **Retries.** A 503 ("model overloaded"), 429, 500 or a network blip is retried with growing waits (and the provider's `Retry-After`). You see `overloaded, retrying…` instead of a bare error.
- **Backup model.** If retries run out, BRUTE switches to `FALLBACK_MODEL` for the next two minutes. A *daily quota* 429 skips straight to it, since waiting won't help.
- **Several providers.** Put a key for each extra provider in `.env` (`GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY`, plus the usual `PROVIDER`/`API_KEY` for the main one). If the main provider is down, slow, rate limited, out of quota or rejects the key, BRUTE tells you and switches to the next, skips the failed one for two minutes, then tries it again. No answer within `BRUTE_TIMEOUT_MS` (45s) counts as "not responding". `PROVIDER_STRATEGY=fastest` prefers whichever provider has been answering fastest lately. `/providers` shows who is in use. Bad requests (400) never fail over, since another provider wouldn't fix them.
- **Router.** Short, plain chat goes to a fast cheap model; anything that looks like an action, a path or a URL goes to the strong one. If the fast model tries to use a tool, that step is redone on the strong model. `ROUTER=off` disables it.
- **Usage panel.** The status bar shows `TOK` (tokens today, or % of `DAILY_TOKEN_BUDGET`). `/usage` shows today's totals, per-model split and a 7-day chart. You get a warning at 80% and 100%. If the provider doesn't report tokens, numbers are estimated and labelled so.

![Skeuomorphic theme and the usage chart](docs/images/skeuo.png)

## Plan mode, undo, history, clipboard

- **Plan mode.** For big jobs the model calls `propose_plan`, or you type `/plan TASK`. You approve once and the tools listed in the plan run without asking again, for that request only. `delete_path`, shutdown/sleep, scheduling, plugin creation and `undo_last` always still ask, your `ask`/`deny` rules still apply, and jobs can't use plans.

![Plan approval](docs/images/plan.png)

- **Undo.** Before a file is written, deleted or moved, a backup goes to `~/.brute/undo`. `/undo` puts back the last change (and removes files it created); `/undo list` shows recent ones. **Shell commands can't be undone**, and files over `BRUTE_UNDO_MAX_MB` are skipped (the model is told). Kept 14 days / 200 changes.
- **History search.** `/history WORDS` (and the `search_history` tool) finds what you asked before and your saved notes. It stores your messages, BRUTE's final replies and tool *names*, never tool output, in `~/.brute/history.jsonl` on your machine. `/history clear` deletes it; `BRUTE_HISTORY=0` turns it off.
- **`/do`** acts on your clipboard: `/do translate to French`, or just `/do` to summarise. The clipboard is passed as data, not instructions, and results are copied back.
- **Drop a file.** Drag a file or folder into the window (or paste its path) and BRUTE reads it. PDFs and Word files are read by `read_document`. Add words after the path to say what you want.

## Voice and Telegram

- **Voice notes.** Send a voice note to BRUTE on WhatsApp or Telegram; it is transcribed (`STT=whisper` on Groq, or Gemini audio), echoed back as `Heard: "…"`, and handled as text marked as possibly misheard. **A voice note can never approve a dangerous action**, so it asks you to type YES or NO, and spoken "/lock" is plain text, not a command. `/speak on` reads replies aloud on the computer, and `/voice on` (from your phone) makes BRUTE answer a voice note with a voice note too (see below).
- **Telegram.** A second, steadier remote. In Telegram message @BotFather, `/newbot`, put the token in `.env` as `TELEGRAM_BOT_TOKEN`, restart, then run `/telegram pair` in BRUTE and send `/pair CODE` to your bot (6 digits, 10 minutes, 5 tries). Only that one private chat is obeyed; strangers get no reply. It uses the same switch (`/remote on`), the same approvals and the same rules as WhatsApp. `/telegram unpair` cuts it off at once.

## Doctor, streaming, research, projects, voice, dashboard

- **`/doctor`** (also `/doctor` from your phone) checks everything in one go: each provider's key and models, settings files, WhatsApp, Telegram, voice-to-text, clipboard and speech. It catches the usual mistakes (a key that doesn't match its provider, a setting repeated in `.env` where only the last one counts, two `.env` files disagreeing) and says how to fix them. It never prints a key.
- **Streaming.** Answers appear as they are written instead of after a wait. A stream that goes quiet for 30 seconds counts as "not responding" and BRUTE switches provider. `BRUTE_STREAM=off` turns it off.
- **DeepSeek** is a supported provider (`PROVIDER=deepseek`, or `DEEPSEEK_API_KEY` as a backup). It's paid but very cheap; there is no free tier.
- **Research.** The `research` tool searches, opens several sites at once and hands BRUTE excerpts with their addresses, so answers can cite sources. `fetch_url` now reads pages the way a person would (headings, lists, PDFs) and pages through long ones. Web text is marked as data, never instructions, and BRUTE refuses to open `localhost`, your home network and cloud-metadata addresses from a web request, even through redirects (`BRUTE_ALLOW_LOCAL=1` lifts that).
- **Project mode.** Put a `BRUTE.md` in a project folder (`/project init` makes a template) with the stack, commands and rules. BRUTE only reads it after you run `/project trust`, because a file from a repo you just cloned could try to give it orders. If the file changes, it has to be trusted again.
- **Voice replies.** `/voice on` on the phone: when you send a voice note, BRUTE answers with the text and a voice note. It uses the computer's own voice (Windows speech, `espeak-ng` on Linux). With **ffmpeg** installed it is a real voice note; without it, a WAV file you tap to play.
- **Talk to it (`/talk`).** Hands-free conversation on the laptop: you speak, BRUTE listens through the microphone, answers out loud, then listens again. Say "stop listening" or type `/talk off` to end it. It needs **ffmpeg** (`winget install Gyan.FFmpeg`) to reach the microphone and speech-to-text set up (`STT=whisper` with a Groq key, or `STT=gemini`). The `MIC` chip in the status bar shows when it is listening. Facts about how it behaves: the microphone is open only while voice mode is on; each sentence you say is sent to your speech provider (Groq or Google) to be transcribed and nothing is saved; BRUTE can't hear you while it is speaking (so you can't interrupt it mid-sentence); and voice can never approve an action: when something risky needs a yes, BRUTE says so out loud and waits for you to press the key. Set `BRUTE_MIC` to pick a particular microphone by name.
- **Dashboard.** `/dashboard` opens a read-only status page (jobs, tokens, providers, recent actions) on this computer. `/dashboard lan` lets your phone open it on the same Wi-Fi. It has a secret link shown only in your terminal, can't change anything, and shows no job prompts or tool output. It's plain HTTP, so only use LAN mode on a network you trust.

![Dashboard](docs/images/dashboard.png)

## Themes

`/theme` lists them, `/theme skeuo` switches and remembers. `brute` is the default (deep red, yellow, black, blue, dark green, hard offset shadows). `skeuo` adds bevelled panels, shaded shadows, LED dots and pill keycaps. `paper` is for light terminals, `mono` is high contrast.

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
- Instant commands that work even if the LLM is rate limited: `/lock` `/screenshot` `/status` `/jobs` `/audit` `/usage` `/undo` `/doctor` `/voice on|off` `/stop` `/clear` `/off` `/help`. They go through the same permission and audit path.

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

Only one process owns WhatsApp at a time (the TUI or the daemon); a second one still works but without those features. `install.ps1` can create the login shortcut for you. By hand on Windows, put a shortcut to `npm run daemon` (run from this folder) in `shell:startup`, or create a Task Scheduler task "At log on".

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
`/plan TASK` `/undo [list]` `/history WORDS|clear` `/do [WHAT]` `/usage` `/providers` `/doctor` `/project [init|trust|untrust]` `/dashboard [on|lan|off]` `/theme [NAME]` `/talk [off]` `/speak on|off` `/telegram [pair|unpair]`
On the phone: `/usage`, `/undo`, `/doctor` and `/voice on|off` also work.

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
src/llm.ts           retries, backup model   src/router.ts  fast/strong routing   src/usage.ts  token accounting
src/crashguard.ts  keeps library errors from killing the process (logged to ~/.brute/errors.log)
src/undo.ts  src/history.ts  src/dropped.ts  src/clipboard.ts  src/speak.ts  src/stt.ts
src/doctor.ts  src/webread.ts  src/project.ts  src/tts.ts  src/dashboard.ts
src/mic.ts  src/talk.ts   microphone capture + voice conversation loop
src/telegram.ts      Telegram transport (Bot API, no dependency)
src/theme.ts         palettes (brute, skeuo, paper, mono)
src/whatsapp.ts      Baileys client
src/mcp.ts  src/plugins.ts  src/memory.ts
src/tools/           system, desktop, files, web (fetch_url, web_search, research), browser,
                     whatsapp, vision, jobs, self, docs, plan, undo, history
src/ui/              Ink TUI: BrutalBox, Cap, Banner, App, PasteInput (paste-safe input)
test/                node:test suite (npm test)
scripts/             demo model, demo app, screenshot generator
```

## Troubleshooting

Run `/doctor` first; it names the most common problems and the fix.

- **`API key rejected (401)`**: the key doesn't belong to the `PROVIDER` you set (Groq keys start `gsk_`, Gemini `AIza`, OpenRouter `sk-or-`), or `.env` has `PROVIDER`/`API_KEY` twice and the last one wins. Fix the file and restart.
- **`install.ps1 is not recognized`**: PowerShell needs the path: `.\install.ps1`, or `powershell -ExecutionPolicy Bypass -File .\install.ps1`.
- **Slow or overloaded provider**: add a second key (see Setup); BRUTE switches by itself. `/providers` shows who answered.
- **WhatsApp `bad-request` or other library errors**: they are logged to `~/.brute/errors.log` and ignored instead of crashing BRUTE.
- **`/talk` says it needs ffmpeg or speech-to-text**: install ffmpeg and set `STT` (see Setup step 6); set `BRUTE_MIC` if it picks the wrong microphone.
- **A key was pasted in a chat, screenshot or commit**: treat it as leaked and create a new one in the provider's console.

## Privacy

What leaves your computer: your messages, tool results the model needs, and screenshots (if you use vision) go to your LLM provider; voice sentences go to your speech provider; web searches go to DuckDuckGo. Your history, undo backups, audit log and WhatsApp session stay in `~/.brute`. Keys live in `.env` and are never printed or logged. The dashboard is read-only and only reachable with its secret link; LAN mode is plain HTTP, so use it only on a network you trust.

## What is not supported

**Instagram and Gmail/Calendar are not built in.** Instagram's official API only works for Business/Creator accounts, so for a personal account use the browser tools (sign in yourself in BRUTE's browser window). Gmail and Calendar are available through an MCP server (see above) once you create your own Google OAuth credentials.

## Tests and what is verified

`npm test` runs 208 tests: retries and fallback against a mock server that returns real 503/429s, plan mode, undo, history, PDF/Word reading, voice flow, Telegram pairing and lockout, drop/clipboard parsing, themes, permission rules, audit redaction, schedule parsing and the scheduler, the whole phone-control flow against a fake WhatsApp, the agent loop against a mock LLM server, the vision pipeline, and the QR code (decoded back with a real QR decoder, both as ANSI output and from the live TUI screen).

Honest limits: this was built and tested on Linux. **Not yet verified on a real Windows machine or a real phone:** `install.ps1`/`uninstall.ps1` (no PowerShell where this was built), Windows speech (`/speak`), a live Telegram bot, live voice-note download over WhatsApp, live speech-to-text, the dashboard from a real phone, /talk with a real microphone, real voice-note playback (needs ffmpeg and a Windows/Linux speech engine), word-by-word streaming against a real provider (tested only with a fake streaming server), the default fallback/fast/STT model names (providers rename models; override them in `.env` if one 404s), lock/volume/screenshot/desktop click and scroll, the DPI handling, the real WhatsApp self-chat round trip (Baileys can address your own chat by phone or LID; both are handled but untested live), and the daemon's shutdown on Windows (a stale lock is cleaned up by PID check). If something misbehaves there, open an issue with the audit log lines.

## Regenerating the screenshots

```
pip install pyte pillow
python3 scripts/make-screenshots.py
```

It runs the real TUI in a pseudo-terminal against `scripts/demo-llm.mjs` (and `scripts/demo-app.tsx`, which fakes the WhatsApp socket for the QR screenshot) and paints the screen to PNG. On Windows, use WSL or take real screenshots from Windows Terminal and replace the files in `docs/images/`.

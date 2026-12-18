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
| **WhatsApp** | link your account with a QR code, read messages, list chats, send |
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
- **A**: always allow *this tool* for the rest of the session (so a long browsing task doesn't ask 30 times)
- **N** or Esc: deny. BRUTE is told you said no and won't retry

`BRUTE_YOLO=1` turns every confirmation off. Don't.

Other guardrails: plugin tools always ask; MCP tools ask unless the server marks them read-only; BRUTE is instructed never to type passwords or payment details itself (you do that step in the browser window).

## WhatsApp

Type `/wa`, then scan the QR code: WhatsApp → Linked devices → Link a device. The session is saved in `~/.brute/wa-auth` and reconnects automatically. `/wa logout` unlinks it.

BRUTE only sees messages that arrive (or sync) after it connects. Baileys is an unofficial library: don't spam, and expect a small risk to the account.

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

`/help` `/tools` `/plugins` `/memory` `/wa` `/wa logout` `/clear` `/exit`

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
src/index.tsx        entry
src/agent.ts         LLM tool-calling loop, confirmations, memory in the system prompt
src/config.ts        provider presets + env
src/whatsapp.ts      Baileys client
src/mcp.ts           MCP client (~/.brute/mcp.json)
src/plugins.ts       plugin loader (~/.brute/plugins)
src/memory.ts        saved notes (~/.brute/memory.md)
src/tools/           system, desktop, files, web, browser, whatsapp, self (plugins + memory)
src/ui/              Ink TUI: BrutalBox, Cap, Banner, App
scripts/             demo model + screenshot generator
docs/images/         README screenshots
```

## Regenerating the screenshots

```
pip install pyte pillow
python3 scripts/make-screenshots.py
```

It runs the real TUI in a pseudo-terminal against `scripts/demo-llm.mjs` and paints the screen to PNG. On Windows, use WSL or take real screenshots from Windows Terminal and replace the files in `docs/images/`.

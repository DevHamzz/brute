# BRUTE

A neubrutalist terminal AI agent in TypeScript. Tell it what to do; it calls tools to do it.

**Can do:** lock screen · sleep / shutdown / restart (with cancel) · open apps, files, URLs · volume, mute, media keys ·
screenshots · clipboard · system info · list/kill processes · run any shell command · read/write/delete files ·
web search and page fetch · **WhatsApp** (read, list chats, send).

## Setup (Windows)

1. Install Node.js 20+ from nodejs.org.
2. In this folder: `npm install`
3. Get a **free** API key (any one):
   - Groq: https://console.groq.com/keys  → `PROVIDER=groq`
   - Gemini: https://aistudio.google.com/apikey → `PROVIDER=gemini`
   - OpenRouter: https://openrouter.ai/keys → `PROVIDER=openrouter`
4. Copy `.env.example` to `.env` and fill in `PROVIDER` and `API_KEY`.
5. `npm start`

Use Windows Terminal or PowerShell for the best rendering.

## WhatsApp

Type `/wa`, then scan the QR code: WhatsApp → Linked devices → Link a device.
The session is saved in `~/.brute/wa-auth` and reconnects automatically next time.
`/wa logout` unlinks it.

BRUTE only sees messages that arrive (or sync) after it connects, so ask it to read chats once it has been running a bit.
Baileys is an unofficial library: use it responsibly, don't spam, and expect a small risk to the account.

## Safety

Tools marked dangerous ask **y/n** before running: `whatsapp_send`, `run_shell`, `write_file`, `delete_path`,
`kill_process`, `shutdown_computer`, `sleep_computer`. See them all with `/tools` (`!` = asks first).
`BRUTE_YOLO=1` turns confirmations off. Don't.

## Commands

`/help` `/tools` `/wa` `/wa logout` `/clear` `/exit`

## Adding a tool

Add an object to `src/tools/*.ts`:

```ts
{
  name: "my_tool",
  description: "What it does, so the model knows when to use it.",
  parameters: { type: "object", properties: { x: { type: "string" } }, required: ["x"] },
  dangerous: true,                      // optional: asks y/n first
  describe: (a) => `DO THING to ${a.x}`, // optional: text shown in the confirm panel
  async run(a) { return "result text the model will read"; },
}
```

## Layout

```
src/index.tsx        entry
src/agent.ts         LLM tool-calling loop
src/config.ts        provider presets + env
src/whatsapp.ts      Baileys client
src/tools/           system, files, web, whatsapp tools
src/ui/              Ink TUI (BrutalBox, Cap, Banner, App)
```

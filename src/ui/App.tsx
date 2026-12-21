import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import { PasteInput } from "./PasteInput.js";
import type { Agent, AgentEvent, ConfirmRequest, Decision } from "../core/agent.js";
import { formatAudit, tailAudit } from "../data/audit.js";
import type { Config } from "../config/config.js";
import type { Engine } from "../core/engine.js";
import { readMemory } from "../data/memory.js";
import { addRule, formatRule, listRules, removeRules, type Effect } from "../config/permissions.js";
import { openFile, qrPngPath, renderQr, saveQrPng, type RenderedQr } from "../platform/qr.js";
import type { ActivityEvent } from "../channels/remote.js";
import { digitsOnly, getSettings, updateSettings } from "../config/settings.js";
import { C, THEMES, THEME_NAMES, applyTheme, currentTheme, setTheme } from "./theme.js";
import { readClipboard } from "../platform/clipboard.js";
import { buildDoMessage, buildDropMessage, DEFAULT_DO_INSTRUCTION, parseDropped } from "../platform/dropped.js";
import { clearHistory, formatHits, historyEnabled, searchHistory } from "../data/history.js";
import { initProject, loadProject, trustProject, untrustProject } from "../config/project.js";
import { recordUtterance } from "../voice/mic.js";
import { sttAvailable, transcribe } from "../voice/stt.js";
import { TalkSession, type TalkState } from "../voice/talk.js";
import { speak, speakable } from "../voice/speak.js";
import { describeEntry, listUndo, undoLast } from "../data/undo.js";
import { budgetStatus, compactNumber, usageReport } from "../core/usage.js";
import type { ToolHost } from "../tools/host.js";
import { TERMINAL_CTX } from "../tools/types.js";
import type { WAStatus, WhatsApp } from "../channels/whatsapp.js";
import { Banner } from "./Banner.js";
import { BrutalBox } from "./BrutalBox.js";
import { BruteCap, Cap, ErrCap, InfoCap, JobCap, PhoneCap, ToolCap, WaCap, YouCap } from "./Cap.js";

type Kind = "banner" | "user" | "assistant" | "tool" | "result" | "error" | "info" | "wa" | "phone" | "job";
interface Item {
  id: number;
  kind: Kind;
  text: string;
  ok?: boolean;
}

const SPIN = ["▀", "▐", "▄", "▌"];

function clip(s: string, max: number, maxLines = 6): string {
  const lines = s.split("\n");
  let out = lines.slice(0, maxLines).join("\n");
  if (lines.length > maxLines) out += `\n… (+${lines.length - maxLines} more lines)`;
  return out.length > max ? out.slice(0, max) + "…" : out;
}

function compactArgs(raw: string): string {
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    return Object.entries(o)
      .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v.length > 60 ? v.slice(0, 60) + "…" : v) : JSON.stringify(v)}`)
      .join(" ");
  } catch {
    return raw;
  }
}

// <Static> output is not width-constrained by Ink, so every line gets an explicit width.
// Without it, long text is hard-wrapped by the terminal and lands under the badge column.
function Line({ item, cfg, width }: { item: Item; cfg: Config; width: number }) {
  if (item.kind === "banner") return <Banner model={cfg.model} provider={cfg.providerLabel} />;

  if (item.kind === "result") {
    return (
      <Box width={width}>
        <Box width={10} flexShrink={0} />
        <Box width={2} flexShrink={0}>
          <Text color={item.ok ? C.green : C.red}>↳ </Text>
        </Box>
        <Box flexGrow={1} flexShrink={1}>
          <Text color={C.dim}>{item.text}</Text>
        </Box>
      </Box>
    );
  }

  const cap =
    item.kind === "user" ? <YouCap /> :
    item.kind === "assistant" ? <BruteCap /> :
    item.kind === "tool" ? <ToolCap /> :
    item.kind === "error" ? <ErrCap /> :
    item.kind === "wa" ? <WaCap /> :
    item.kind === "phone" ? <PhoneCap /> :
    item.kind === "job" ? <JobCap /> :
    <InfoCap />;
  const color =
    item.kind === "user" ? C.yellow :
    item.kind === "error" ? C.red :
    item.kind === "info" ? C.yellow :
    item.kind === "tool" ? C.dim :
    C.paper;

  return (
    <Box width={width} marginTop={item.kind === "user" ? 1 : 0}>
      <Box width={10} flexShrink={0}>
        {cap}
      </Box>
      <Box flexGrow={1} flexShrink={1}>
        <Text color={color}>{item.text}</Text>
      </Box>
    </Box>
  );
}

function statusColor(s: WAStatus): string {
  if (s === "open") return C.green;
  if (s === "qr" || s === "connecting") return C.yellow;
  return C.red;
}

const HELP = [
  "Just type what you want. Examples:",
  '  "lock my laptop"   "take a screenshot"   "what is on my screen?"',
  '  "read my latest whatsapp messages"   "find the cheapest flight to Abuja"',
  '  "every weekday at 7am read my WhatsApp and message me a summary"',
  '  "when Mum messages me on WhatsApp, tell me right away"',
  "Commands:",
  "  /wa  /wa logout  /qr        link WhatsApp (QR code) / open the QR as an image",
  "  /remote on|off              command BRUTE from your phone (message yourself)",
  "  /remote allow|disallow N    extra phone numbers allowed to command BRUTE",
  "  /jobs  /jobs run|rm NAME    scheduled tasks and triggers",
  "  /permissions                saved rules   /allow|/deny|/ask TOOL [REGEX]   /unrule TOOL",
  "  /plan TASK                  BRUTE shows a plan, you approve once, then it runs",
  "  /undo  /undo list           put back files BRUTE changed (shell commands can't be undone)",
  "  /history WORDS  /history clear   search what you asked before (local file)",
  "  /do [WHAT TO DO]            act on whatever is in your clipboard (default: summarise)",
  "  (drag a file or folder into the window to have BRUTE read it)",
  "  /usage                      tokens used today, 7-day chart, free-limit warning",
  "  /dashboard [on|lan|off]     read-only status page: jobs, tokens, providers, recent actions",
  "  /project [init|trust|untrust]  per-folder notes in BRUTE.md (asks before trusting a file)",
  "  /doctor                     test keys, providers, WhatsApp, Telegram, voice, clipboard",
  "  /providers                  which AI providers are in use and how fast each is",
  "  /theme [name]               brute | skeuo | paper | mono",
  "  /talk  /talk off            hands-free voice chat: you speak, BRUTE answers out loud (needs ffmpeg + STT)",
  "  /speak on|off               read replies aloud on this computer",
  "  /telegram [pair|unpair]     second phone remote (needs TELEGRAM_BOT_TOKEN)",
  "  /audit [N]  /stop  /tools  /plugins  /memory  /clear  /exit",
  "Dangerous actions ask first: Y once, A always this session, P always (saved rule), N deny.",
].join("\n");

export function App({ cfg, wa, host, engine }: { cfg: Config; wa: WhatsApp; host: ToolHost; engine: Engine }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const cols = stdout?.columns ?? 100;
  const termRows = stdout?.rows ?? 40;
  const boxWidth = Math.max(40, Math.min(cols - 3, 110));

  useState(() => {
    applyTheme(getSettings().theme);
    return 0;
  });
  const idRef = useRef(1);
  const [items, setItems] = useState<Item[]>([{ id: 0, kind: "banner", text: "" }]);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [pending, setPending] = useState<{ req: ConfirmRequest; resolve: (d: Decision) => void } | null>(null);
  const [waStatus, setWaStatus] = useState<WAStatus>("idle");
  const [qr, setQr] = useState<RenderedQr | null>(null);
  const [remoteOn, setRemoteOn] = useState(getSettings().remote.enabled);
  const [jobCount, setJobCount] = useState(engine.jobs.list().length);
  const [model, setModel] = useState(cfg.model);
  const [themeName, setThemeName] = useState(getSettings().theme);
  const [budget, setBudget] = useState(() => budgetStatus(cfg));
  const [tgState, setTgState] = useState<string>("");
  const speakRef = useRef(getSettings().speak);
  const [talk, setTalk] = useState<TalkState | null>(null);
  const talkRef = useRef<TalkSession | null>(null);
  const busyRef = useRef(false);
  const lastReply = useRef("");
  // Text of the answer while it is still being written. Updates are batched so fast streams don't make the screen flicker.
  const [live, setLive] = useState("");
  const liveBuf = useRef("");
  const liveTimer = useRef<ReturnType<typeof setTimeout>>();
  const flushLive = () => {
    liveTimer.current = undefined;
    setLive(liveBuf.current);
  };
  const clearLive = () => {
    liveBuf.current = "";
    if (liveTimer.current) clearTimeout(liveTimer.current);
    liveTimer.current = undefined;
    setLive("");
  };

  const push = useCallback((kind: Kind, text: string, ok?: boolean) => {
    setItems((prev) => [...prev, { id: idRef.current++, kind, text, ok }]);
  }, []);

  // The terminal's own agent. Phone and job runs have their own agents inside the engine.
  const agentRef = useRef<Agent>();
  if (!agentRef.current) {
    agentRef.current = engine.createAgent("terminal", {
      stream: true,
      confirm: (req) => {
        // In a voice conversation, tell the user out loud that the screen needs them. They answer with the keyboard.
        if (talkRef.current?.running) void speak(`I need your approval on the screen. ${req.summary.split("\n")[0]}`).catch(() => {});
        return new Promise<Decision>((resolve) => setPending({ req, resolve }));
      },
      emit: (e: AgentEvent) => {
        if (e.type === "stream") {
          if (e.reset) return clearLive();
          liveBuf.current += e.text;
          if (!liveTimer.current) liveTimer.current = setTimeout(flushLive, 80);
        } else if (e.type === "assistant") {
          clearLive();
          lastReply.current = e.text;
          push("assistant", e.text);
        } else if (e.type === "model") setModel(e.routed ? `${e.model} (fast)` : e.model);
        else if (e.type === "tool_call") (clearLive(), push("tool", `${e.name} ${compactArgs(e.args)}`));
        else if (e.type === "tool_result") push("result", clip(e.output, 500), e.ok);
        else if (e.type === "error") (clearLive(), push("error", e.text));
        else if (e.type === "info") push("info", e.text);
      },
    });
  }
  const agent = agentRef.current;

  // WhatsApp wiring. Listeners go on BEFORE the engine starts so the first QR code is never missed.
  useEffect(() => {
    const onStatus = (s: WAStatus) => {
      setWaStatus(s);
      if (s === "open") {
        setQr(null);
        push("wa", "WhatsApp linked and online.");
      } else if (s === "logged_out") {
        setQr(null);
        push("wa", "WhatsApp logged out. Run /wa to link again.");
      } else if (s !== "qr") {
        setQr(null);
      }
    };
    const onQr = (code: string) => {
      // ~14 rows go to the panel frame, hint line, command box and status bar.
      const art = renderQr(code, Math.max(20, cols - 8), Math.max(10, termRows - 14));
      setQr(art);
      void saveQrPng(code)
        .then(async () => {
          // A window too small for the code: open the standard PNG instead of leaving the user stuck.
          if (!art.fits) {
            const ok = await openFile(qrPngPath());
            push("info", ok ? "Window too small for the QR code, so I opened it as an image. Scan that." : `Window too small for the QR code. Open ${qrPngPath()} and scan it.`);
          }
        })
        .catch(() => {});
    };
    const onMsg = (m: { chatName: string; sender: string; text: string }) =>
      push("wa", `${m.chatName}${m.sender !== m.chatName ? ` (${m.sender})` : ""}: ${clip(m.text, 200, 3)}`);
    const onErr = (msg: string) => push("error", `WhatsApp: ${msg}`);

    wa.on("status", onStatus);
    wa.on("qr", onQr);
    wa.on("message", onMsg);
    wa.on("error_msg", onErr);
    return () => {
      wa.off("status", onStatus);
      wa.off("qr", onQr);
      wa.off("message", onMsg);
      wa.off("error_msg", onErr);
    };
  }, [wa, push, cols, termRows]);

  // Start the engine (WhatsApp, remote control, schedules) and load plugins and MCP servers in the background.
  useEffect(() => {
    const onActivity = (e: ActivityEvent) => {
      const k: Kind = e.source === "job" ? "job" : "phone";
      if (e.kind === "user") push(k, `▸ ${e.text}`);
      else if (e.kind === "assistant") push(k, `◂ ${e.text}`);
      else if (e.kind === "tool") push("tool", e.text);
      else if (e.kind === "result") push("result", clip(e.text, 500), e.ok);
      else if (e.kind === "error") push("error", e.text);
      else push("info", e.text);
    };
    const onQueued = (label: string, current?: string) => {
      if (label === "terminal") push("info", `Waiting for ${current ?? "another task"} to finish first…`);
    };
    engine.on("activity", onActivity);
    engine.queue.on("queued", onQueued);

    void (async () => {
      const res = await engine.start("tui");
      if (!res.owner) {
        push(
          "info",
          `The BRUTE background daemon (pid ${res.pid}) already runs WhatsApp, remote control and schedules, so this window can't use them. Run "npm run stop" to take over.`,
        );
      } else if (getSettings().remote.enabled) {
        push("info", "Remote control is ON: message yourself on WhatsApp to command BRUTE (send /help there).");
      }
      const proj = loadProject();
      if (proj) push("info", proj.trusted ? `Project notes loaded from ${proj.path}` : `Found ${proj.path} but it isn't trusted yet, so BRUTE ignores it. Read it with /project, then /project trust.`);
      const ext = await engine.loadExtensions();
      ext.info.forEach((l) => push("info", l));
      ext.errors.forEach((l) => push("error", l));
    })().catch((e) => push("error", `Startup: ${(e as Error).message}`));

    return () => {
      engine.off("activity", onActivity);
      engine.queue.off("queued", onQueued);
    };
  }, [engine, push]);

  // Spinner
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((n) => n + 1), 120);
    return () => clearInterval(t);
  }, [busy]);

  // Keep the status bar honest (the phone's /off or a job being added changes these behind our back).
  useEffect(() => {
    const t = setInterval(() => {
      setRemoteOn(getSettings().remote.enabled);
      setJobCount(engine.jobs.list().length);
      setBudget(budgetStatus(cfg));
      const tg = engine.telegram;
      setTgState(!tg ? "" : tg.ready ? "on" : tg.paired ? "..." : "pair");
    }, 3000);
    return () => clearInterval(t);
  }, [engine, cfg]);

  // Confirmation keys
  useInput(
    (input, key) => {
      if (!pending) return;
      const k = input.toLowerCase();
      const answer = (d: Decision) => {
        pending.resolve(d);
        setPending(null);
      };
      if (k === "y") answer("yes");
      else if (k === "a") answer("always");
      else if (k === "p") answer("persist");
      else if (k === "n" || key.escape) answer("no");
    },
    { isActive: !!pending },
  );

  const addPermission = useCallback(
    (effect: Effect, args: string[]) => {
      const [tool, ...rest] = args;
      if (!tool) return push("error", `Usage: /${effect} TOOL [REGEX]   e.g. /${effect} run_shell ^git (status|log)`);
      const match = rest.join(" ").trim() || undefined;
      if (match) {
        try {
          new RegExp(match, "im");
        } catch (e) {
          return push("error", `Bad regex: ${(e as Error).message}`);
        }
      }
      try {
        const added = addRule({ effect, tool, match });
        push("info", added ? `Saved: ${formatRule({ effect, tool, match })}` : "That rule already exists.");
      } catch (e) {
        push("error", (e as Error).message);
      }
    },
    [push],
  );

  // Reset the scrollback so a theme change repaints everything in the new colours.
  const resetScreen = useCallback(() => {
    stdout?.write("\x1b[2J\x1b[3J\x1b[H");
    setItems([]);
  }, [stdout]);

  /** Run one request and return the final answer. Shared by typed requests and voice conversations. */
  const askAgent = useCallback(
    async (message: string): Promise<string> => {
      busyRef.current = true;
      setBusy(true);
      try {
        const reply = await engine.queue.run("terminal", (signal) => agent.send(message, { signal }));
        setBudget(budgetStatus(cfg));
        return reply;
      } finally {
        clearLive();
        busyRef.current = false;
        setBusy(false);
      }
    },
    [agent, cfg, engine],
  );

  const sendToAgent = useCallback(
    (shown: string, message: string) => {
      if (busy) return push("info", "Still working on the last request. /stop cancels it.");
      push("user", shown);
      askAgent(message)
        .then(() => {
          if (speakRef.current && lastReply.current) void speak(speakable(lastReply.current)).catch(() => {});
        })
        .catch((e) => push("error", (e as Error).message));
    },
    [askAgent, busy, push],
  );

  const stopTalk = useCallback(() => talkRef.current?.stop(), []);

  const startTalk = useCallback(() => {
    if (talkRef.current?.running) return push("info", "Already listening. Say \"stop listening\" or type /talk off.");
    if (!sttAvailable(cfg)) return push("error", "Voice conversation needs speech-to-text. Set STT=whisper (Groq) or STT=gemini with a key in .env, then restart. /doctor shows what's missing.");
    const session = new TalkSession({
      record: (signal) => recordUtterance({ signal }),
      transcribe: (wav) => transcribe(cfg, wav, "audio/wav"),
      ask: async (text) => {
        // If you are typing a request at the same moment, let it finish first.
        while (busyRef.current) await new Promise((r) => setTimeout(r, 300));
        return askAgent(`[Voice conversation: the user is speaking out loud and will hear your answer read aloud. Their words were transcribed automatically and may contain mishearings, so if something risky is unclear, ask first. Answer in a few plain spoken sentences: no markdown, no lists, no code blocks.] ${text}`);
      },
      speak: (t) => speak(speakable(t, 900)),
      onHeard: (t) => push("user", `🎤 ${t}`),
      onState: (st, detail) => {
        setTalk(st === "stopped" ? null : st);
        if (st === "stopped") push("info", detail ? `Voice mode ended: ${detail}` : "Voice mode off. The microphone is closed.");
        else if (detail) push("info", detail);
      },
    });
    talkRef.current = session;
    push("info", `Voice mode on. Speak after the MIC light shows LISTENING. Say "stop listening" or type /talk off to end it.\nEach sentence you say is sent to ${cfg.stt.kind === "gemini" ? "Google" : "your speech provider"} to be transcribed; nothing is saved. BRUTE can't hear you while it is talking.`);
    void session.run().catch((e) => push("error", `Voice: ${(e as Error).message}`));
  }, [askAgent, cfg, push]);

  const runCommand = useCallback(
    (cmd: string) => {
      const [name, ...rest] = cmd.slice(1).trim().split(/\s+/);
      switch (name) {
        case "help":
          push("info", HELP);
          break;
        case "tools":
          push("info", host.all().map((t) => `${t.dangerous ? "!" : " "} ${t.name}`).join("\n") + "\n(! = asks for confirmation)");
          break;
        case "plugins":
          push("info", host.pluginNames().length ? `Plugins: ${host.pluginNames().join(", ")}` : "No plugins yet. Ask BRUTE to build one, or drop .mjs files in ~/.brute/plugins");
          break;
        case "memory":
          push("info", readMemory() || "No saved notes yet. Tell BRUTE to remember something.");
          break;
        case "clear":
          agent.reset();
          push("info", "Conversation memory wiped.");
          break;
        case "talk": {
          if (rest[0] === "off") {
            if (!talkRef.current?.running) return push("info", "Voice mode isn't on.");
            stopTalk();
            break;
          }
          startTalk();
          break;
        }
        case "stop": {
          stopTalk();
          const n = engine.queue.cancelAll();
          push("info", n ? "Stopping…" : "Nothing is running.");
          break;
        }
        case "wa":
          if (!engine.owner) {
            push("info", wa.unavailableReason());
          } else if (rest[0] === "logout") {
            void wa.logout();
          } else if (wa.status === "open") {
            push("info", "WhatsApp is already connected.");
          } else {
            push("info", "Connecting to WhatsApp…");
            void wa.connect().catch((e) => push("error", `WhatsApp: ${(e as Error).message}`));
          }
          break;
        case "qr":
          void openFile(qrPngPath()).then((ok) =>
            push(ok ? "info" : "error", ok ? `Opened the QR code image (${qrPngPath()}).` : `Couldn't open it. The image is at ${qrPngPath()} (it exists while a QR code is waiting to be scanned).`),
          );
          break;
        case "remote": {
          const sub = (rest[0] ?? "status").toLowerCase();
          if (sub === "on" || sub === "off") {
            const on = sub === "on";
            updateSettings((s) => {
              s.remote.enabled = on;
            });
            setRemoteOn(on);
            push("info", on ? "Remote control ON. Message yourself on WhatsApp (Settings > the 'Message yourself' chat) and BRUTE will act. Send /help there." : "Remote control OFF.");
            if (on && engine.owner && wa.status === "open") {
              void engine.notifyOwner("Remote control is ON. Message yourself here to command me. Send /help for commands.");
            } else if (on && wa.status !== "open") {
              push("info", "WhatsApp isn't connected yet. Run /wa and scan the QR code.");
            }
          } else if (sub === "allow" || sub === "disallow") {
            const n = digitsOnly(rest[1] ?? "");
            if (n.length < 7) return push("error", `Usage: /remote ${sub} 2348012345678`);
            const s = updateSettings((st) => {
              st.remote.allow = sub === "allow" ? [...new Set([...st.remote.allow, n])] : st.remote.allow.filter((x) => x !== n);
            });
            push("info", `Extra allowed numbers: ${s.remote.allow.join(", ") || "none"}`);
          } else {
            const s = getSettings();
            push("info", [...engine.statusLines(), `Extra allowed numbers: ${s.remote.allow.join(", ") || "none (only your own chat)"}`].join("\n"));
          }
          break;
        }
        case "jobs": {
          if (rest[0] === "rm" && rest[1]) {
            try {
              push("info", engine.jobs.remove(rest[1]) ? `Removed "${rest[1]}".` : `No job named "${rest[1]}".`);
            } catch (e) {
              push("error", (e as Error).message);
            }
            setJobCount(engine.jobs.list().length);
          } else if (rest[0] === "run" && rest[1]) {
            push("info", engine.runNow(rest[1]));
          } else {
            void Promise.resolve(host.get("list_jobs")!.run({}, TERMINAL_CTX)).then((r) => push("info", typeof r === "string" ? r : r.text));
          }
          break;
        }
        case "permissions": {
          const { rules, errors, path } = listRules();
          push(
            "info",
            [
              rules.length ? rules.map(formatRule).join("\n") : "No saved rules. Dangerous tools ask; everything else runs.",
              ...errors.map((e) => `! ${e}`),
              `File: ${path}`,
              "Add: /allow TOOL [REGEX]   /deny TOOL [REGEX]   /ask TOOL [REGEX]   Remove: /unrule TOOL",
            ].join("\n"),
          );
          break;
        }
        case "allow":
        case "deny":
        case "ask":
          addPermission(name, rest);
          break;
        case "unrule":
          try {
            push("info", rest[0] ? `Removed ${removeRules(rest[0])} rule(s) for ${rest[0]}.` : "Usage: /unrule TOOL");
          } catch (e) {
            push("error", (e as Error).message);
          }
          break;
        case "audit": {
          const lines = tailAudit(Math.min(40, Math.max(1, Number(rest[0]) || 15))).map(formatAudit);
          push("info", lines.length ? lines.join("\n") : "Nothing logged yet.");
          break;
        }
        case "plan": {
          const task = rest.join(" ").trim();
          if (!task) return push("error", "Usage: /plan TASK   e.g. /plan clean up my Downloads folder");
          sendToAgent(task, `Plan first. Before doing anything, call propose_plan with clear steps and the tools you expect to use. Then carry out the plan once it is approved.\n\nTask: ${task}`);
          break;
        }
        case "undo": {
          if (rest[0] === "list") {
            const l = listUndo(10);
            push("info", l.length ? l.map(describeEntry).join("\n") : "Nothing to undo.");
            break;
          }
          const r = undoLast();
          if (!r.entry) push("info", "Nothing to undo.");
          else
            push(
              r.problems.length ? "error" : "info",
              [`Undid: ${describeEntry(r.entry)}`, ...r.restored.map((x) => `  restored ${x}`), ...r.removed.map((x) => `  removed ${x}`), ...r.problems.map((x) => `! ${x}`)].join("\n"),
            );
          break;
        }
        case "history": {
          if (rest[0] === "clear") {
            clearHistory();
            return push("info", "History deleted.");
          }
          if (!historyEnabled()) return push("info", "History is off (BRUTE_HISTORY=0).");
          const q = rest.join(" ").trim();
          if (!q) return push("error", "Usage: /history WORDS   or   /history clear");
          push("info", formatHits(searchHistory(q, { limit: 8 })));
          break;
        }
        case "do": {
          const instruction = rest.join(" ").trim() || DEFAULT_DO_INSTRUCTION;
          void readClipboard()
            .then((clip) => {
              if (!clip.trim()) return push("error", "Your clipboard is empty. Copy some text first.");
              sendToAgent(`/do ${instruction} (${clip.length} chars from clipboard)`, buildDoMessage(instruction, clip));
            })
            .catch((e) => push("error", `Clipboard: ${(e as Error).message}`));
          break;
        }
        case "usage":
          setBudget(budgetStatus(cfg));
          push("info", usageReport(cfg));
          break;
        case "dashboard": {
          const sub = rest[0]?.toLowerCase() ?? "on";
          if (sub === "off") {
            void engine.stopDashboard().then((was) => push("info", was ? "Dashboard stopped." : "The dashboard wasn't running."));
            break;
          }
          if (sub !== "on" && sub !== "lan") return push("error", "Usage: /dashboard [on|lan|off]");
          const lan = sub === "lan";
          void engine
            .startDashboard(lan, () => agent.providerHealth().map((h) => ({ label: h.label, ok: h.ok, ms: h.ms })))
            .then((url) =>
              push(
                "info",
                `Dashboard (read-only) is running:\n${url}\n` +
                  (lan
                    ? "Open that link on your phone while it is on the same Wi-Fi. It is plain HTTP, so only use this on a network you trust. Anyone with the link can see your activity."
                    : "This computer only. Use /dashboard lan to open it from your phone.") +
                  "\nThe link contains a secret token: don't share it. /dashboard off stops it.",
              ),
            )
            .catch((e) => push("error", `Dashboard: ${(e as Error).message}`));
          break;
        }
        case "project": {
          const sub = rest[0]?.toLowerCase();
          if (sub === "init") {
            const r = initProject();
            return push("info", r.created ? `Created ${r.path}. Fill it in, then run /project trust.` : `${r.path} already exists.`);
          }
          const p = loadProject();
          if (!p) return push("info", "No BRUTE.md here or in a parent folder. Run /project init to create one for this folder.");
          if (sub === "trust") {
            trustProject(p);
            return push("info", `Trusted ${p.path}. BRUTE will follow it from the next message. If the file changes you'll be asked again.`);
          }
          if (sub === "untrust") {
            untrustProject(p);
            return push("info", `No longer trusted: ${p.path}`);
          }
          push("info", `${p.path}  [${p.trusted ? "trusted, in use" : "NOT trusted, ignored"}]\n${p.content.slice(0, 1200)}${p.content.length > 1200 ? "\n…" : ""}${p.trusted ? "" : "\n\nRead it first. If you wrote it or trust whoever did, run /project trust."}`);
          break;
        }
        case "doctor":
          push("info", "Checking your setup…");
          void engine
            .doctor()
            .then((r) => push("info", r))
            .catch((e) => push("error", `Doctor failed: ${(e as Error).message}`));
          break;
        case "providers": {
          const h = agent.providerHealth();
          push(
            "info",
            [
              `Strategy: ${cfg.strategy}${h.length < 2 ? "   (no backup providers: add OPENROUTER_API_KEY / GEMINI_API_KEY / GROQ_API_KEY to .env)" : ""}`,
              ...h.map((x, i) => `${i === 0 ? "main  " : "backup"} ${x.label.padEnd(11)} ${x.ok ? "ready" : "cooling off after failures"}${x.ms ? `   ~${(x.ms / 1000).toFixed(1)}s per answer` : ""}`),
            ].join("\n"),
          );
          break;
        }
        case "theme": {
          const n = rest[0]?.toLowerCase();
          if (!n) {
            push("info", THEME_NAMES.map((k) => `${k === themeName ? "▶" : " "} ${k.padEnd(6)} ${THEMES[k].label}`).join("\n") + "\nSwitch: /theme NAME");
            break;
          }
          if (!setTheme(n)) return push("error", `Unknown theme "${n}". Options: ${THEME_NAMES.join(", ")}`);
          updateSettings((st) => {
            st.theme = n;
          });
          setThemeName(n);
          // The log above is already painted in the old colours, so repaint everything from the top.
          resetScreen();
          push("banner", "");
          push("info", `Theme: ${n}${currentTheme().skeuo ? " (skeuomorphic)" : ""}`);
          break;
        }
        case "speak": {
          const on = rest[0] === "on" ? true : rest[0] === "off" ? false : !speakRef.current;
          speakRef.current = on;
          updateSettings((st) => {
            st.speak = on;
          });
          push("info", on ? "Replies will be read aloud on this computer." : "Speech off.");
          break;
        }
        case "telegram": {
          const tg = engine.telegram;
          if (!tg) return push("info", "Telegram isn't set up. Create a bot with @BotFather, put its token in .env as TELEGRAM_BOT_TOKEN, restart, then run /telegram pair.");
          if (!engine.owner) return push("info", "The background daemon owns the remote apps right now. Run \"npm run stop\" first.");
          if (rest[0] === "unpair") {
            tg.unpair();
            return push("info", "Telegram unpaired. Nobody can command BRUTE from there until you pair again.");
          }
          if (rest[0] === "pair") {
            const code = tg.beginPairing();
            return push("info", `Open Telegram, find your bot${tg.username ? ` @${tg.username}` : ""} and send:  /pair ${code}\nThe code works for 10 minutes. Then turn remote control on with /remote on.`);
          }
          push("info", engine.statusLines().join("\n") + (tg.paired ? "" : "\nNot paired yet. Run /telegram pair."));
          break;
        }
        case "exit":
        case "quit":
          stopTalk();
          exit();
          break;
        default:
          push("error", `Unknown command /${name}. Try /help.`);
      }
    },
    [addPermission, agent, cfg, engine, exit, host, push, resetScreen, sendToAgent, startTalk, stopTalk, themeName, wa],
  );

  const onSubmit = useCallback(
    (text: string) => {
      const t = text.trim();
      setValue("");
      if (!t) return;
      if (t.startsWith("/")) return runCommand(t); // /stop, /usage etc. work while BRUTE is busy
      if (busy) {
        push("info", "Still working on the last request. Type /stop to cancel it, then ask again.");
        return setValue(text); // keep what you typed or pasted
      }
      // A file or folder dragged into the window pastes its path: let BRUTE read it.
      const dropped = parseDropped(t);
      if (dropped) {
        const names = dropped.paths.map((x) => x.split(/[\\/]/).pop()).join(", ");
        return sendToAgent(`📎 ${names}${dropped.rest ? "  " + dropped.rest : ""}`, buildDropMessage(dropped));
      }
      sendToAgent(t, t);
    },
    [busy, runCommand, sendToAgent],
  );

  const qrWidth = qr ? Math.min(cols - 2, qr.columns + 6) : 0;

  return (
    <Box flexDirection="column">
      <Static items={items}>{(item) => <Line key={item.id} item={item} cfg={cfg} width={Math.max(40, cols - 1)} />}</Static>

      {qr ? (
        // A plain bold-bordered box on purpose: the offset-shadow panels measure themselves a frame late, and a stray
        // shadow cell over the QR code would make it unscannable.
        <Box borderStyle="bold" borderColor={C.green} flexDirection="column" paddingX={1} width={qrWidth} flexShrink={0}>
          <Text>
            <Text color={C.red}>●</Text> <Text color={C.yellow}>●</Text> <Text color={C.green}>●</Text>
            {"  "}
            <Text color={C.green} bold>
              LINK WHATSAPP
            </Text>
          </Text>
          <Text color={C.paper}>Phone: WhatsApp › Settings › Linked devices › Link a device</Text>
          {qr.fits ? (
            <Box flexDirection="column">
              {qr.runs.map((row, y) => (
                <Text key={y}>
                  {row.map((r, i) => (
                    <Text key={i} color={r.fg} backgroundColor={r.bg}>
                      {r.text}
                    </Text>
                  ))}
                </Text>
              ))}
            </Box>
          ) : (
            <Text color={C.yellow}>This terminal window is too small to show the QR code. Enlarge it, or type /qr to open the QR as an image.</Text>
          )}
          <Text color={C.dim}>Can't scan it? Type /qr to open it as an image.</Text>
        </Box>
      ) : null}

      {pending ? (
        <BrutalBox title="CONFIRM" color={C.red} shadow={C.redDark} width={boxWidth}>
          <Text color={C.paper}>{pending.req.summary}</Text>
          {pending.req.explicit ? <Text color={C.dim}>(one of your permission rules asks about this tool)</Text> : null}
          <Box marginTop={1}>
            <Cap label="Y" bg={C.green} edge={C.greenDark} fg={C.paper} />
            <Text color={C.paper}> once  </Text>
            <Cap label="A" bg={C.yellow} edge={C.yellowDark} />
            <Text color={C.paper}> session  </Text>
            {pending.req.explicit || pending.req.tool === "propose_plan" ? null : (
              <>
                <Cap label="P" bg={C.blue} edge={C.blueDark} fg={C.paper} />
                <Text color={C.paper}> always (saved)  </Text>
              </>
            )}
            <Cap label="N" bg={C.red} edge={C.redDark} fg={C.paper} />
            <Text color={C.paper}> deny</Text>
          </Box>
        </BrutalBox>
      ) : (
        <>
          {busy && live ? (
            <Box marginBottom={1}>
              <Text color={C.paper} wrap="wrap">
                {"◂ "}
                {live.split("\n").slice(-12).join("\n").slice(-1500)}
                <Text color={C.yellow}>▌</Text>
              </Text>
            </Box>
          ) : null}
          {busy ? (
            <Box>
              <Text color={C.yellow} bold>
                {SPIN[tick % SPIN.length]}{" "}
              </Text>
              <Text color={C.dim}>working…  (type /stop to cancel)</Text>
            </Box>
          ) : null}
          <BrutalBox title={busy ? "COMMAND (busy)" : "COMMAND"} color={C.yellow} shadow={C.red} width={boxWidth}>
            <Box>
              <Text color={C.yellow} bold>
                ❯{" "}
              </Text>
              <PasteInput value={value} onChange={setValue} onSubmit={onSubmit} placeholder="tell BRUTE what to do…  (/help)" />
            </Box>
          </BrutalBox>
        </>
      )}

      <Box marginTop={1}>
        <Cap label={`WA ${waStatus}`} bg={statusColor(waStatus)} edge={C.black} fg={waStatus === "qr" || waStatus === "connecting" ? C.black : C.paper} />
        <Text> </Text>
        <Cap label={`REMOTE ${remoteOn ? "on" : "off"}`} bg={remoteOn ? C.blue : C.dim} edge={C.black} fg={C.paper} />
        <Text> </Text>
        {talk ? (
          <>
            <Cap label={`MIC ${talk}`} bg={talk === "listening" ? C.red : talk === "thinking" ? C.blue : C.green} edge={talk === "listening" ? C.redDark : talk === "thinking" ? C.blueDark : C.greenDark} fg={C.paper} />
            <Text> </Text>
          </>
        ) : null}
        <Cap label={`JOBS ${jobCount}`} bg={C.paper} edge={C.dim} />
        {budget.level === "none" && budget.used === 0 ? null : (
          <>
            <Text> </Text>
            <Cap
              label={budget.budget ? `TOK ${budget.pct}%` : `TOK ${compactNumber(budget.used)}`}
              bg={budget.level === "over" ? C.red : budget.level === "warn" ? C.yellow : C.paper}
              edge={budget.level === "over" ? C.redDark : budget.level === "warn" ? C.yellowDark : C.dim}
              fg={budget.level === "over" ? C.paper : C.black}
            />
          </>
        )}
        {tgState ? (
          <>
            <Text> </Text>
            <Cap label={`TG ${tgState}`} bg={tgState === "on" ? C.green : C.dim} edge={tgState === "on" ? C.greenDark : C.black} fg={C.paper} />
          </>
        ) : null}
        <Text color={C.dim}>  {model}{cfg.yolo ? "  " : ""}</Text>
        {cfg.yolo ? <Cap label="YOLO" bg={C.red} edge={C.redDark} fg={C.paper} /> : null}
      </Box>
    </Box>
  );
}

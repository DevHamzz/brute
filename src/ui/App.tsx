import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import TextInput from "ink-text-input";
import type { Agent, AgentEvent, ConfirmRequest, Decision } from "../agent.js";
import { formatAudit, tailAudit } from "../audit.js";
import type { Config } from "../config.js";
import type { Engine } from "../engine.js";
import { readMemory } from "../memory.js";
import { addRule, formatRule, listRules, removeRules, type Effect } from "../permissions.js";
import { openFile, qrPngPath, renderQr, saveQrPng, type RenderedQr } from "../qr.js";
import type { ActivityEvent } from "../remote.js";
import { digitsOnly, getSettings, updateSettings } from "../settings.js";
import { C } from "../theme.js";
import type { ToolHost } from "../tools/host.js";
import { TERMINAL_CTX } from "../tools/types.js";
import type { WAStatus, WhatsApp } from "../whatsapp.js";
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
  "  /audit [N]  /stop  /tools  /plugins  /memory  /clear  /exit",
  "Dangerous actions ask first: Y once, A always this session, P always (saved rule), N deny.",
].join("\n");

export function App({ cfg, wa, host, engine }: { cfg: Config; wa: WhatsApp; host: ToolHost; engine: Engine }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const cols = stdout?.columns ?? 100;
  const termRows = stdout?.rows ?? 40;
  const boxWidth = Math.max(40, Math.min(cols - 3, 110));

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

  const push = useCallback((kind: Kind, text: string, ok?: boolean) => {
    setItems((prev) => [...prev, { id: idRef.current++, kind, text, ok }]);
  }, []);

  // The terminal's own agent. Phone and job runs have their own agents inside the engine.
  const agentRef = useRef<Agent>();
  if (!agentRef.current) {
    agentRef.current = engine.createAgent("terminal", {
      confirm: (req) => new Promise<Decision>((resolve) => setPending({ req, resolve })),
      emit: (e: AgentEvent) => {
        if (e.type === "assistant") push("assistant", e.text);
        else if (e.type === "tool_call") push("tool", `${e.name} ${compactArgs(e.args)}`);
        else if (e.type === "tool_result") push("result", clip(e.output, 500), e.ok);
        else if (e.type === "error") push("error", e.text);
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
    }, 3000);
    return () => clearInterval(t);
  }, [engine]);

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
        case "stop": {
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
        case "exit":
        case "quit":
          exit();
          break;
        default:
          push("error", `Unknown command /${name}. Try /help.`);
      }
    },
    [addPermission, agent, engine, exit, host, push, wa],
  );

  const onSubmit = useCallback(
    (text: string) => {
      const t = text.trim();
      setValue("");
      if (!t || busy) return;
      if (t.startsWith("/")) return runCommand(t);
      push("user", t);
      setBusy(true);
      engine.queue
        .run("terminal", (signal) => agent.send(t, { signal }))
        .catch((e) => push("error", (e as Error).message))
        .finally(() => setBusy(false));
    },
    [agent, busy, engine, push, runCommand],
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
            {pending.req.explicit ? null : (
              <>
                <Cap label="P" bg={C.blue} edge={C.blueDark} fg={C.paper} />
                <Text color={C.paper}> always (saved)  </Text>
              </>
            )}
            <Cap label="N" bg={C.red} edge={C.redDark} fg={C.paper} />
            <Text color={C.paper}> deny</Text>
          </Box>
        </BrutalBox>
      ) : busy ? (
        <Box>
          <Text color={C.yellow} bold>
            {SPIN[tick % SPIN.length]}{" "}
          </Text>
          <Text color={C.dim}>working…  (/stop to cancel)</Text>
        </Box>
      ) : (
        <BrutalBox title="COMMAND" color={C.yellow} shadow={C.red} width={boxWidth}>
          <Box>
            <Text color={C.yellow} bold>
              ❯{" "}
            </Text>
            <TextInput value={value} onChange={setValue} onSubmit={onSubmit} placeholder="tell BRUTE what to do…  (/help)" />
          </Box>
        </BrutalBox>
      )}

      <Box marginTop={1}>
        <Cap label={`WA ${waStatus}`} bg={statusColor(waStatus)} edge={C.black} fg={waStatus === "qr" || waStatus === "connecting" ? C.black : C.paper} />
        <Text> </Text>
        <Cap label={`REMOTE ${remoteOn ? "on" : "off"}`} bg={remoteOn ? C.blue : C.dim} edge={C.black} fg={C.paper} />
        <Text> </Text>
        <Cap label={`JOBS ${jobCount}`} bg={C.paper} edge={C.dim} />
        <Text color={C.dim}>  {cfg.model}{cfg.yolo ? "  " : ""}</Text>
        {cfg.yolo ? <Cap label="YOLO" bg={C.red} edge={C.redDark} fg={C.paper} /> : null}
      </Box>
    </Box>
  );
}

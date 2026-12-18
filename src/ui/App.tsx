import React, { useCallback, useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput, useStdout } from "ink";
import TextInput from "ink-text-input";
import { createRequire } from "node:module";
import { Agent, type AgentEvent } from "../agent.js";
import type { Config } from "../config.js";
import { C } from "../theme.js";
import { buildTools } from "../tools/index.js";
import { WhatsApp, type WAStatus } from "../whatsapp.js";
import { Banner } from "./Banner.js";
import { BrutalBox } from "./BrutalBox.js";
import { BruteCap, Cap, ErrCap, InfoCap, ToolCap, WaCap, YouCap } from "./Cap.js";

const require = createRequire(import.meta.url);
const qrcode = require("qrcode-terminal") as typeof import("qrcode-terminal");

type Kind = "banner" | "user" | "assistant" | "tool" | "result" | "error" | "info" | "wa";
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
    const s = Object.entries(o)
      .map(([k, v]) => `${k}=${typeof v === "string" ? JSON.stringify(v.length > 60 ? v.slice(0, 60) + "…" : v) : String(v)}`)
      .join(" ");
    return s;
  } catch {
    return raw;
  }
}

function Line({ item, cfg }: { item: Item; cfg: Config }) {
  if (item.kind === "banner") return <Banner model={cfg.model} provider={cfg.providerLabel} />;

  if (item.kind === "result") {
    return (
      <Box>
        <Box width={10} flexShrink={0} />
        <Text color={item.ok ? C.green : C.red}>↳ </Text>
        <Box flexShrink={1}>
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
    <InfoCap />;
  const color =
    item.kind === "user" ? C.yellow :
    item.kind === "error" ? C.red :
    item.kind === "info" ? C.yellow :
    item.kind === "tool" ? C.dim :
    C.paper;

  return (
    <Box marginTop={item.kind === "user" ? 1 : 0}>
      <Box width={10} flexShrink={0}>
        {cap}
      </Box>
      <Box flexShrink={1}>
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

export function App({ cfg }: { cfg: Config }) {
  const { exit } = useApp();
  const { stdout } = useStdout();
  const cols = stdout?.columns ?? 100;
  const boxWidth = Math.max(40, Math.min(cols - 3, 110));

  const idRef = useRef(1);
  const [items, setItems] = useState<Item[]>([{ id: 0, kind: "banner", text: "" }]);
  const [value, setValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [pending, setPending] = useState<{ q: string; resolve: (ok: boolean) => void } | null>(null);
  const [waStatus, setWaStatus] = useState<WAStatus>("idle");
  const [qrArt, setQrArt] = useState<string | null>(null);

  const push = useCallback((kind: Kind, text: string, ok?: boolean) => {
    setItems((prev) => [...prev, { id: idRef.current++, kind, text, ok }]);
  }, []);

  // One WhatsApp client and one agent for the lifetime of the app.
  const waRef = useRef<WhatsApp>();
  if (!waRef.current) waRef.current = new WhatsApp();
  const wa = waRef.current;

  const agentRef = useRef<Agent>();
  const toolsRef = useRef(buildTools(wa));
  if (!agentRef.current) {
    agentRef.current = new Agent(
      cfg,
      toolsRef.current,
      (q) => new Promise<boolean>((resolve) => setPending({ q, resolve })),
      (e: AgentEvent) => {
        if (e.type === "assistant") push("assistant", e.text);
        else if (e.type === "tool_call") push("tool", `${e.name} ${compactArgs(e.args)}`);
        else if (e.type === "tool_result") push("result", clip(e.output, 500), e.ok);
        else if (e.type === "error") push("error", e.text);
      },
    );
  }
  const agent = agentRef.current;

  // WhatsApp wiring
  useEffect(() => {
    const onStatus = (s: WAStatus) => {
      setWaStatus(s);
      if (s === "open") {
        setQrArt(null);
        push("wa", "WhatsApp linked and online.");
      } else if (s === "logged_out") {
        setQrArt(null);
        push("wa", "WhatsApp logged out. Run /wa to link again.");
      } else if (s !== "qr") {
        setQrArt(null);
      }
    };
    const onQr = (qr: string) => qrcode.generate(qr, { small: true }, (art: string) => setQrArt(art));
    const onMsg = (m: { chatName: string; sender: string; text: string }) =>
      push("wa", `${m.chatName}${m.sender !== m.chatName ? ` (${m.sender})` : ""}: ${clip(m.text, 200, 3)}`);
    const onErr = (msg: string) => push("error", `WhatsApp: ${msg}`);

    wa.on("status", onStatus);
    wa.on("qr", onQr);
    wa.on("message", onMsg);
    wa.on("error_msg", onErr);
    if (wa.hasSession()) void wa.connect().catch((e) => push("error", `WhatsApp: ${(e as Error).message}`));
    return () => {
      wa.off("status", onStatus);
      wa.off("qr", onQr);
      wa.off("message", onMsg);
      wa.off("error_msg", onErr);
    };
  }, [wa, push]);

  // Spinner
  useEffect(() => {
    if (!busy) return;
    const t = setInterval(() => setTick((n) => n + 1), 120);
    return () => clearInterval(t);
  }, [busy]);

  // y / n for dangerous actions
  useInput(
    (input, key) => {
      if (!pending) return;
      const k = input.toLowerCase();
      if (k === "y") {
        pending.resolve(true);
        setPending(null);
      } else if (k === "n" || key.escape) {
        pending.resolve(false);
        setPending(null);
      }
    },
    { isActive: !!pending },
  );

  const runCommand = useCallback(
    (cmd: string) => {
      const [name, ...rest] = cmd.slice(1).trim().split(/\s+/);
      switch (name) {
        case "help":
          push(
            "info",
            [
              "Just type what you want. Examples:",
              '  "lock my laptop"   "set volume to 30"   "take a screenshot"',
              '  "read my latest whatsapp messages"   "tell Mum on whatsapp I\'m on my way"',
              "Commands: /wa  /wa logout  /tools  /clear  /exit",
              "Dangerous actions (send, delete, shell, shutdown) ask y/n first.",
            ].join("\n"),
          );
          break;
        case "tools":
          push("info", toolsRef.current.map((t) => `${t.dangerous ? "!" : " "} ${t.name}`).join("\n") + "\n(! = asks for confirmation)");
          break;
        case "clear":
          agent.reset();
          push("info", "Conversation memory wiped.");
          break;
        case "wa":
          if (rest[0] === "logout") {
            void wa.logout();
          } else if (wa.status === "open") {
            push("info", "WhatsApp is already connected.");
          } else {
            push("info", "Connecting to WhatsApp…");
            void wa.connect().catch((e) => push("error", `WhatsApp: ${(e as Error).message}`));
          }
          break;
        case "exit":
        case "quit":
          exit();
          break;
        default:
          push("error", `Unknown command /${name}. Try /help.`);
      }
    },
    [agent, exit, push, wa],
  );

  const onSubmit = useCallback(
    (text: string) => {
      const t = text.trim();
      setValue("");
      if (!t || busy) return;
      if (t.startsWith("/")) return runCommand(t);
      push("user", t);
      setBusy(true);
      agent
        .send(t)
        .catch((e) => push("error", (e as Error).message))
        .finally(() => setBusy(false));
    },
    [agent, busy, push, runCommand],
  );

  return (
    <Box flexDirection="column">
      <Static items={items}>{(item) => <Line key={item.id} item={item} cfg={cfg} />}</Static>

      {qrArt ? (
        <Box marginBottom={1}>
          <BrutalBox title="LINK WHATSAPP" color={C.green} shadow={C.greenDark} width={Math.min(boxWidth, 60)}>
            <Text color={C.paper}>Phone: WhatsApp › Linked devices › Link a device</Text>
            <Text>{qrArt}</Text>
          </BrutalBox>
        </Box>
      ) : null}

      {pending ? (
        <BrutalBox title="CONFIRM" color={C.red} shadow={C.redDark} width={boxWidth}>
          <Text color={C.paper}>{pending.q}</Text>
          <Box marginTop={1}>
            <Cap label="Y" bg={C.green} edge={C.greenDark} fg={C.paper} />
            <Text color={C.paper}> allow   </Text>
            <Cap label="N" bg={C.red} edge={C.redDark} fg={C.paper} />
            <Text color={C.paper}> deny</Text>
          </Box>
        </BrutalBox>
      ) : busy ? (
        <Box>
          <Text color={C.yellow} bold>
            {SPIN[tick % SPIN.length]}{" "}
          </Text>
          <Text color={C.dim}>working…</Text>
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
        <Text color={C.dim}>  {cfg.model}{cfg.yolo ? "  " : ""}</Text>
        {cfg.yolo ? <Cap label="YOLO" bg={C.red} edge={C.redDark} fg={C.paper} /> : null}
      </Box>
    </Box>
  );
}

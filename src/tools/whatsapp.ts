import type { WhatsApp, WAMessage } from "../whatsapp.js";
import { num, str, type Tool } from "./types.js";

function line(m: WAMessage): string {
  const t = new Date(m.ts * 1000).toLocaleString();
  return `[${t}] ${m.chatName} | ${m.fromMe ? "me" : m.sender}: ${m.text}`;
}

export function whatsappTools(wa: WhatsApp): Tool[] {
  return [
    {
      name: "whatsapp_status",
      description: "Check whether WhatsApp is connected.",
      parameters: { type: "object", properties: {} },
      async run() {
        if (wa.status === "open") return "WhatsApp is connected.";
        if (wa.status === "qr") return "Waiting for the user to scan the QR code shown in the terminal.";
        return `WhatsApp is not connected (status: ${wa.status}). The user can run /wa to link it.`;
      },
    },
    {
      name: "whatsapp_connect",
      description: "Start linking WhatsApp. If not yet linked, a QR code appears in the terminal for the user to scan.",
      parameters: { type: "object", properties: {} },
      async run() {
        await wa.connect();
        return wa.hasSession()
          ? "Reconnecting with the saved session."
          : "A QR code is now shown in the terminal. Ask the user to scan it: WhatsApp > Linked devices > Link a device.";
      },
    },
    {
      name: "whatsapp_list_chats",
      description:
        "List recent WhatsApp chats seen since BRUTE connected (name, last message). Only includes chats with activity or synced history.",
      parameters: {
        type: "object",
        properties: { limit: { type: "number", description: "Default 15" } },
      },
      async run(a) {
        if (wa.status !== "open") return `WhatsApp is not connected (status: ${wa.status}).`;
        const chats = wa.listChats(Math.min(50, Math.floor(num(a, "limit", 15))));
        if (!chats.length) return "No chats seen yet. Messages appear here as they arrive or sync.";
        return chats
          .map((c) => `- ${c.name} (${c.jid.split("@")[0]}): ${c.last.slice(0, 80)}`)
          .join("\n");
      },
    },
    {
      name: "whatsapp_read",
      description:
        "Read recent WhatsApp messages, optionally for one chat (contact name, group name or phone number). Only messages seen since BRUTE connected are available.",
      parameters: {
        type: "object",
        properties: {
          chat: { type: "string", description: "Contact/group name or phone number. Omit for all chats." },
          limit: { type: "number", description: "Default 15" },
        },
      },
      async run(a) {
        if (wa.status !== "open") return `WhatsApp is not connected (status: ${wa.status}).`;
        const msgs = wa.readMessages(a?.chat, Math.min(100, Math.floor(num(a, "limit", 15))));
        return msgs.length ? msgs.map(line).join("\n") : "No messages found.";
      },
    },
    {
      name: "whatsapp_send",
      description:
        "Send a WhatsApp text message to a contact name, group name or phone number (with country code, digits only).",
      parameters: {
        type: "object",
        properties: {
          to: { type: "string", description: "Contact/group name or phone number like 2348012345678" },
          text: { type: "string" },
        },
        required: ["to", "text"],
      },
      dangerous: true,
      describe: (a) => `SEND WhatsApp to "${a?.to}":\n"${a?.text}"`,
      async run(a) {
        const who = await wa.send(str(a, "to"), str(a, "text"));
        return `Message sent to ${who}.`;
      },
    },
  ];
}

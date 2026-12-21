// Demo entry used only for README screenshots: the real TUI, but WhatsApp is faked so no phone is needed.
// A QR payload with the same shape and length as WhatsApp's is emitted when you type /wa.
import React from "react";
import { render } from "ink";
import { loadConfig } from "../src/config/config.js";
import { Engine } from "../src/core/engine.js";
import { ToolHost } from "../src/tools/host.js";
import { App } from "../src/ui/App.js";
import { WhatsApp } from "../src/channels/whatsapp.js";

const b64 = (n: number, seed: number) =>
  Array.from({ length: n }, (_, i) => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"[(i * 7 + seed * 13 + ((i * i) % 11)) % 64]).join("");
export const FAKE_QR = `2@${b64(80, 1)},${b64(44, 2)}=,${b64(44, 3)}=,${b64(22, 4)}==`;

class DemoWhatsApp extends WhatsApp {
  async connect() {
    this.status = "qr";
    this.emit("status", "qr");
    this.emit("qr", FAKE_QR);
  }
}

const cfg = loadConfig();
const wa = new DemoWhatsApp();
const host = new ToolHost();
const engine = new Engine(cfg, wa, host);
const app = render(<App cfg={cfg} wa={wa} host={host} engine={engine} />);
await app.waitUntilExit();
await engine.stop();
await host.shutdown();
process.exit(0);

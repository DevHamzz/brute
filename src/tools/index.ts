import type { WhatsApp } from "../whatsapp.js";
import { browserTools } from "./browser.js";
import { desktopTools } from "./desktop.js";
import { fileTools } from "./files.js";
import type { ToolHost } from "./host.js";
import { selfTools } from "./self.js";
import { systemTools } from "./system.js";
import type { Tool } from "./types.js";
import { webTools } from "./web.js";
import { whatsappTools } from "./whatsapp.js";

export function buildTools(wa: WhatsApp, host: ToolHost): Tool[] {
  return [
    ...systemTools,
    ...desktopTools,
    ...fileTools,
    ...webTools,
    ...browserTools,
    ...whatsappTools(wa),
    ...selfTools(host),
  ];
}

export type { Tool };

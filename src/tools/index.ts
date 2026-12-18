import type { WhatsApp } from "../whatsapp.js";
import { fileTools } from "./files.js";
import { systemTools } from "./system.js";
import type { Tool } from "./types.js";
import { webTools } from "./web.js";
import { whatsappTools } from "./whatsapp.js";

export function buildTools(wa: WhatsApp): Tool[] {
  return [...systemTools, ...fileTools, ...webTools, ...whatsappTools(wa)];
}

export type { Tool };

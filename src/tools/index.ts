import type { Config } from "../config/config.js";
import type { JobHub } from "../automation/jobs.js";
import type { WhatsApp } from "../channels/whatsapp.js";
import { browserTools } from "./browser.js";
import { desktopTools } from "./desktop.js";
import { docTools } from "./docs.js";
import { fileTools } from "./files.js";
import { historyTools } from "./history.js";
import { planTools } from "./plan.js";
import { undoTools } from "./undo.js";
import type { ToolHost } from "./host.js";
import { jobTools } from "./jobs.js";
import { selfTools } from "./self.js";
import { systemTools } from "./system.js";
import type { Tool } from "./types.js";
import { visionTools } from "./vision.js";
import { webTools } from "./web.js";
import { whatsappTools } from "./whatsapp.js";

export function buildTools(wa: WhatsApp, host: ToolHost, cfg: Config, hub: JobHub): Tool[] {
  return [
    ...systemTools,
    ...desktopTools,
    ...visionTools(cfg),
    ...fileTools,
    ...docTools,
    ...planTools,
    ...undoTools,
    ...historyTools,
    ...webTools,
    ...browserTools,
    ...whatsappTools(wa),
    ...jobTools(host, hub),
    ...selfTools(host),
  ];
}

export type { Tool };

import { appendFileSync, existsSync, renameSync, statSync } from "node:fs";
import type { Engine } from "./engine.js";
import { daemonLogFile } from "../config/paths.js";
import { qrPngPath, renderQr, saveQrPng } from "../platform/qr.js";
import type { ToolHost } from "../tools/host.js";
import type { WhatsApp } from "../channels/whatsapp.js";

/**
 * Headless mode: no UI, just WhatsApp remote control, schedules and triggers, running until stopped.
 * Start it with `npm run daemon` (or at login, see README). Logs go to the console and ~/.brute/daemon.log.
 */
export async function runDaemon(engine: Engine, wa: WhatsApp, host: ToolHost): Promise<void> {
  const file = daemonLogFile();
  try {
    if (existsSync(file) && statSync(file).size > 2 * 1024 * 1024) renameSync(file, `${file}.1`);
  } catch {
    /* rotation is best effort */
  }
  const log = (s: string) => {
    const line = `${new Date().toISOString()} ${s}`;
    console.log(line);
    try {
      appendFileSync(file, line + "\n");
    } catch {
      /* ignore */
    }
  };

  engine.on("activity", (e: { source: string; kind: string; text: string }) =>
    log(`[${e.source}/${e.kind}] ${e.text.replace(/\s+/g, " ").slice(0, 300)}`),
  );
  wa.on("status", (s: string) => log(`WhatsApp: ${s}`));
  wa.on("error_msg", (m: string) => log(`WhatsApp error: ${m}`));
  wa.on("qr", (qr: string) => {
    log("Scan this QR code: WhatsApp > Settings > Linked devices > Link a device");
    const art = renderQr(qr, process.stdout.columns ?? 80, process.stdout.rows ?? 40);
    if (art.fits) console.log(art.text);
    else log("Your terminal window is too small to draw the QR code, so scan the image instead.");
    void saveQrPng(qr)
      .then(() => log(`QR code image saved: ${qrPngPath()} (open it and scan it)`))
      .catch(() => {});
  });

  const res = await engine.start("daemon");
  if (!res.owner) {
    console.error(`Another BRUTE (pid ${res.pid}) is already running WhatsApp and schedules. Stop it first with: npm run stop`);
    process.exit(1);
  }

  log(`BRUTE daemon started (pid ${process.pid}).`);
  for (const line of engine.statusLines()) log(line);
  if (!wa.hasSession()) log("WhatsApp is not linked yet. Run the app once and use /wa, or scan the QR code if one appears.");

  void engine
    .loadExtensions()
    .then(({ info, errors }) => {
      info.forEach(log);
      errors.forEach((e) => log(`ERROR ${e}`));
    })
    .catch((e) => log(`ERROR loading extensions: ${(e as Error).message}`));

  const shutdown = async () => {
    log("Shutting down…");
    await engine.stop().catch(() => {});
    await host.shutdown().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  // The scheduler's interval keeps the process alive; this makes it explicit.
  setInterval(() => {}, 1 << 30);
}

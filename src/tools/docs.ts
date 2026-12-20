import { readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { str, type Tool } from "./types.js";

const MAX_CHARS = 20000;
const MAX_BYTES = 40 * 1024 * 1024;

const expand = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") || p.startsWith("~\\") ? join(homedir(), p.slice(2)) : resolve(p));

export async function extractPdf(buf: Buffer, maxPages = 60): Promise<{ text: string; pages: number }> {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const doc = await pdfjs.getDocument({ data: new Uint8Array(buf), useSystemFonts: true, verbosity: 0 }).promise;
  const parts: string[] = [];
  const n = Math.min(doc.numPages, maxPages);
  for (let i = 1; i <= n; i++) {
    const page = await doc.getPage(i);
    const tc = await page.getTextContent();
    parts.push(tc.items.map((it: any) => ("str" in it ? it.str + (it.hasEOL ? "\n" : " ") : "")).join("").replace(/[ \t]+\n/g, "\n"));
    if (parts.join("\n").length > MAX_CHARS * 2) break;
  }
  const pages = doc.numPages;
  await (doc as any).destroy?.();
  return { text: parts.join("\n\n--- page break ---\n\n").trim(), pages };
}

export async function extractDocx(buf: Buffer): Promise<string> {
  const mammoth = await import("mammoth");
  const r = await mammoth.extractRawText({ buffer: buf });
  return r.value.trim();
}

export async function readDocument(path: string): Promise<string> {
  const p = expand(path);
  const st = await stat(p);
  if (st.isDirectory()) return "That is a folder. Use list_dir.";
  if (st.size > MAX_BYTES) return `That file is ${(st.size / 1048576).toFixed(0)} MB; too big to read here.`;
  const ext = extname(p).toLowerCase();
  const buf = await readFile(p);
  let text: string;
  let note = "";
  if (ext === ".pdf") {
    const r = await extractPdf(buf);
    text = r.text;
    note = `PDF, ${r.pages} page(s)`;
    if (!text) return `${note}. No text found: it is probably a scanned image. Open it and use look_at_screen, or OCR it with a tool.`;
  } else if (ext === ".docx") {
    text = await extractDocx(buf);
    note = "Word document";
  } else if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".zip", ".exe", ".mp3", ".mp4", ".mov", ".wav", ".7z", ".rar"].includes(ext)) {
    return `${ext} is a binary format this tool cannot read as text. Size: ${(st.size / 1024).toFixed(0)} KB.`;
  } else {
    text = buf.toString("utf8");
    if (text.includes("\u0000")) return "That looks like a binary file, not text.";
    note = "text file";
  }
  const shown = text.length > MAX_CHARS ? `${text.slice(0, MAX_CHARS)}\n…[${text.length} chars total, truncated]` : text;
  return `(${note})\n${shown}`;
}

export const docTools: Tool[] = [
  {
    name: "read_document",
    description: "Read the text of a document: PDF, Word (.docx) or any text file. Use this for PDFs and Word files; read_file is only for plain text.",
    parameters: { type: "object", properties: { path: { type: "string" } }, required: ["path"] },
    async run(a) {
      return readDocument(str(a, "path"));
    },
  },
];

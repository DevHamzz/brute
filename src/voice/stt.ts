import OpenAI, { toFile } from "openai";
import type { Config } from "../config/config.js";

/** "audio/ogg; codecs=opus" -> "audio/ogg" */
export const baseMime = (m: string) => m.split(";")[0].trim().toLowerCase() || "audio/ogg";

const EXT: Record<string, string> = { "audio/ogg": "ogg", "audio/opus": "opus", "audio/mpeg": "mp3", "audio/mp4": "m4a", "audio/aac": "aac", "audio/wav": "wav", "audio/webm": "webm", "audio/x-m4a": "m4a" };

export type FetchLike = (url: string, init?: any) => Promise<{ ok: boolean; status: number; text(): Promise<string>; json(): Promise<any> }>;

export function sttAvailable(cfg: Config): boolean {
  return cfg.stt.kind !== "off" && !!cfg.stt.apiKey;
}

/**
 * Turn a voice note into text.
 *  - whisper: any OpenAI-compatible /audio/transcriptions endpoint (Groq, OpenAI...).
 *  - gemini: Gemini's own API, which accepts audio directly.
 */
export async function transcribe(cfg: Config, audio: Buffer, mime: string, fetchImpl: FetchLike = fetch as any): Promise<string> {
  if (!sttAvailable(cfg)) throw new Error("speech-to-text is off. Set STT=whisper or STT=gemini in .env");
  if (!audio.length) throw new Error("the audio was empty");
  const type = baseMime(mime);

  if (cfg.stt.kind === "gemini") {
    const host = process.env.GEMINI_NATIVE_URL ?? "https://generativelanguage.googleapis.com/v1beta";
    const res = await fetchImpl(`${host}/models/${cfg.stt.model}:generateContent`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": cfg.stt.apiKey },
      body: JSON.stringify({
        contents: [
          {
            parts: [
              { text: "Transcribe this voice message exactly. Reply with only the words spoken, in the language spoken. If there is no speech, reply with nothing." },
              { inline_data: { mime_type: type, data: audio.toString("base64") } },
            ],
          },
        ],
      }),
    });
    if (!res.ok) throw new Error(`Gemini transcription failed (${res.status}): ${(await res.text()).slice(0, 200)}`);
    const body = await res.json();
    const text = (body?.candidates?.[0]?.content?.parts ?? []).map((p: any) => p?.text ?? "").join(" ").trim();
    return text;
  }

  const client = new OpenAI({ apiKey: cfg.stt.apiKey, baseURL: cfg.stt.baseURL, maxRetries: 1 });
  const file = await toFile(audio, `voice.${EXT[type] ?? "ogg"}`, { type });
  try {
    const r = await client.audio.transcriptions.create({ file, model: cfg.stt.model, response_format: "json" });
    return (r.text ?? "").trim();
  } catch (e) {
    const err = e as any;
    throw new Error(`transcription failed${err?.status ? ` (${err.status})` : ""}: ${String(err?.error?.message ?? err?.message ?? e).slice(0, 200)}`);
  }
}

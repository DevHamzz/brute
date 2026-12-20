/**
 * Hands-free conversation: listen, understand, answer, speak, listen again. Half-duplex on purpose: the microphone is
 * closed while BRUTE speaks, so it never hears itself, and you can't interrupt mid-sentence (that needs echo
 * cancellation). Voice can never approve an action; approvals stay on the keyboard.
 */
export interface TalkDeps {
  /** Record one sentence; null = nobody spoke. Must stop when the signal aborts. */
  record: (signal: AbortSignal) => Promise<Buffer | null>;
  /** Audio (WAV) to text. */
  transcribe: (wav: Buffer) => Promise<string>;
  /** Run one request through the agent; resolves with the final answer. */
  ask: (text: string) => Promise<string>;
  /** Speak the answer; resolves when finished. */
  speak: (text: string) => Promise<unknown>;
  onState: (s: TalkState, detail?: string) => void;
  /** Spoken text the user said, for display. */
  onHeard: (text: string) => void;
}

export type TalkState = "listening" | "thinking" | "speaking" | "stopped";

const STOP = /^(please )?(stop|end|exit|quit|turn off)( the)?( voice( mode)?| talking| listening| conversation)?[.!]?$|^(goodbye|good bye|bye)( brute)?[.!]?$|^stop listening[.!]?$/i;
export const isStopPhrase = (t: string) => STOP.test(t.trim().replace(/^brute[, ]+/i, ""));

/** Whisper often "hears" these in silence or noise. Ignore them rather than act on them. */
const NOISE = /^(you|thank you\.?|thanks for watching[.!]?|bye\.?|\.+|um+|uh+|hmm+|)$/i;
export const isNoise = (t: string) => NOISE.test(t.trim());

export class TalkSession {
  private ctl?: AbortController;
  running = false;
  constructor(private d: TalkDeps) {}

  stop() {
    this.ctl?.abort();
  }

  async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    this.ctl = new AbortController();
    const { signal } = this.ctl;
    let failures = 0;
    try {
      while (!signal.aborted) {
        this.d.onState("listening");
        let wav: Buffer | null;
        try {
          wav = await this.d.record(signal);
        } catch (e) {
          this.d.onState("stopped", (e as Error).message);
          return;
        }
        if (signal.aborted) break;
        if (!wav) continue;
        let text = "";
        try {
          text = (await this.d.transcribe(wav)).trim();
          failures = 0;
        } catch (e) {
          // A provider hiccup shouldn't end the conversation, but don't loop forever on a dead service.
          if (++failures >= 3) {
            this.d.onState("stopped", `Can't understand audio right now: ${(e as Error).message}`);
            return;
          }
          this.d.onState("thinking", `Couldn't transcribe that (${(e as Error).message}). Try again.`);
          continue;
        }
        if (!text || isNoise(text)) continue;
        this.d.onHeard(text);
        if (isStopPhrase(text)) {
          await this.d.speak("Okay, I've stopped listening.").catch(() => {});
          break;
        }
        this.d.onState("thinking");
        let reply = "";
        try {
          reply = await this.d.ask(text);
        } catch (e) {
          reply = `Something went wrong: ${(e as Error).message}`;
        }
        if (signal.aborted) break;
        if (reply.trim()) {
          this.d.onState("speaking");
          await this.d.speak(reply).catch(() => {});
        }
      }
    } finally {
      this.running = false;
      this.d.onState("stopped");
    }
  }
}

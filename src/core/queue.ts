import { EventEmitter } from "node:events";

/**
 * Only one agent run happens at a time (terminal, phone, scheduled job...). They share one browser and one desktop,
 * so interleaving them would make them click on each other. Runs wait their turn; /stop cancels them.
 */
export class RunQueue extends EventEmitter {
  private chain: Promise<unknown> = Promise.resolve();
  private active?: { label: string; ctl: AbortController };
  private pending = new Set<AbortController>();

  get current(): string | undefined {
    return this.active?.label;
  }

  get waiting(): number {
    return this.pending.size;
  }

  run<T>(label: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const ctl = new AbortController();
    const mustWait = !!this.active || this.pending.size > 0;
    this.pending.add(ctl);
    if (mustWait) this.emit("queued", label, this.active?.label);

    const task = this.chain.then(async () => {
      this.pending.delete(ctl);
      this.active = { label, ctl };
      this.emit("start", label);
      try {
        return await fn(ctl.signal);
      } finally {
        this.active = undefined;
        this.emit("end", label);
      }
    });
    this.chain = task.catch(() => undefined);
    return task;
  }

  /** Abort the running task and everything queued behind it. Returns how many were cancelled. */
  cancelAll(): number {
    let n = 0;
    if (this.active && !this.active.ctl.signal.aborted) {
      this.active.ctl.abort();
      n++;
    }
    for (const ctl of this.pending) {
      ctl.abort();
      n++;
    }
    return n;
  }
}

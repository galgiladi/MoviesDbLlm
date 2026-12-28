/**
 * Fixed-window counter held in memory: resets on restart and is not shared between processes, so running
 * several instances needs a shared store instead.
 */
export class WindowLimiter {
  private windows = new Map<string, { startedAt: number; count: number }>();

  constructor(
    private readonly max: number,
    private readonly windowMs: number,
  ) {}

  /** Seconds until `id` may proceed, or 0 when it has room now. Does not count anything. */
  retryAfter(id: string, now = Date.now()): number {
    const w = this.windows.get(id);
    const used = w && now - w.startedAt < this.windowMs ? w.count : 0;
    if (used < this.max) return 0;
    const startedAt = w && now - w.startedAt < this.windowMs ? w.startedAt : now;
    return Math.max(1, Math.ceil((startedAt + this.windowMs - now) / 1000));
  }

  count(id: string, now = Date.now()): void {
    const w = this.windows.get(id);
    if (w && now - w.startedAt < this.windowMs) {
      w.count += 1;
      return;
    }
    if (this.windows.size >= 10_000) this.prune(now);
    this.windows.set(id, { startedAt: now, count: 1 });
  }

  private prune(now: number): void {
    for (const [id, w] of this.windows) {
      if (now - w.startedAt >= this.windowMs) this.windows.delete(id);
    }
  }
}

export const MINUTE_MS = 60_000;
export const DAY_MS = 24 * 60 * MINUTE_MS;

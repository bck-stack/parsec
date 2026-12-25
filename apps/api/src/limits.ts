import type { NextFunction, Request, RequestHandler, Response } from "express";

/** How often the lists below forget visitors who stopped coming. */
const SWEEP_MS = 10 * 60_000;

/** At most `max` requests per visitor in one window, for the routes that cost something. */
export function createRateLimit(max: number, windowMs: number): RequestHandler {
  const hits = new Map<string, { count: number; resetAt: number }>();
  let sweepAt = Date.now() + SWEEP_MS;
  return (req: Request, res: Response, next: NextFunction) => {
    const key = req.ip || "local";
    const now = Date.now();
    if (now > sweepAt) {
      for (const [ip, e] of hits) if (now > e.resetAt) hits.delete(ip);
      sweepAt = now + SWEEP_MS;
    }
    const entry = hits.get(key);
    if (!entry || now > entry.resetAt) {
      hits.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (entry.count >= max) return res.status(429).json({ error: "Rate limit exceeded. Please wait before retrying." });
    entry.count += 1;
    return next();
  };
}

export interface UsedUp {
  /** Whose turns are used up: this visitor's, or everybody's for today. */
  by: "visitor" | "day";
  retryAfterSecs: number;
}

/** Counts what one visitor used in a window and what everybody together used in a day. */
export class UsageLimit {
  private readonly visitors = new Map<string, number[]>();
  private day: number[] = [];
  private sweepAt = 0;

  constructor(private readonly max: { perVisitor: number; windowMs: number; perDay: number }) {}

  /** Null when `visitor` may go on. Counts nothing. */
  check(visitor: string, now = Date.now()): UsedUp | null {
    const { perVisitor, windowMs, perDay } = this.max;
    const mine = (this.visitors.get(visitor) ?? []).filter((t) => now - t < windowMs);
    this.day = this.day.filter((t) => now - t < 86_400_000);
    const wait = (first: number, span: number) => Math.max(1, Math.ceil((first + span - now) / 1000));
    if (mine.length >= perVisitor) return { by: "visitor", retryAfterSecs: wait(mine[0]!, windowMs) };
    if (this.day.length >= perDay) return { by: "day", retryAfterSecs: wait(this.day[0]!, 86_400_000) };
    return null;
  }

  count(visitor: string, now = Date.now()): void {
    const recent = (times: number[]) => times.filter((t) => now - t < this.max.windowMs);
    if (now > this.sweepAt) {
      for (const [ip, times] of this.visitors) if (recent(times).length === 0) this.visitors.delete(ip);
      this.sweepAt = now + SWEEP_MS;
    }
    this.visitors.set(visitor, [...recent(this.visitors.get(visitor) ?? []), now]);
    this.day.push(now);
  }

  /** `check`, and counts the turn when there is one left. */
  take(visitor: string, now = Date.now()): UsedUp | null {
    const usedUp = this.check(visitor, now);
    if (!usedUp) this.count(visitor, now);
    return usedUp;
  }

  /** Visitors it remembers. */
  get size(): number {
    return this.visitors.size;
  }
}

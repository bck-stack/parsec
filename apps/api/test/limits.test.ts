import { describe, expect, it } from "vitest";
import { UsageLimit } from "../src/limits.js";

describe("UsageLimit", () => {
  const minute = 60_000;

  it("counts per visitor and for everybody, and says when the next turn is", () => {
    const limit = new UsageLimit({ perVisitor: 2, windowMs: 10 * minute, perDay: 3 });
    expect(limit.take("a", 0)).toBeNull();
    expect(limit.take("a", minute)).toBeNull();
    expect(limit.take("a", 2 * minute)).toEqual({ by: "visitor", retryAfterSecs: 480 });
    expect(limit.take("b", 2 * minute)).toBeNull();
    expect(limit.take("c", 2 * minute)).toEqual({ by: "day", retryAfterSecs: 86_280 });
    expect(limit.take("c", 86_400_000)).toBeNull();
  });

  it("only looks when asked to check", () => {
    const limit = new UsageLimit({ perVisitor: 1, windowMs: minute, perDay: 9 });
    expect(limit.check("a", 0)).toBeNull();
    expect(limit.check("a", 0)).toBeNull();
  });

  it("forgets visitors who stopped coming", () => {
    const limit = new UsageLimit({ perVisitor: 1, windowMs: minute, perDay: 10_000 });
    for (let i = 0; i < 1_000; i++) limit.take(`10.0.0.${i}`, 1);
    expect(limit.size).toBe(1_000);
    limit.take("late", 20 * minute);
    expect(limit.size).toBe(1);
  });
});

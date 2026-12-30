import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { askAgain } from "../src/askAgain.js";

beforeEach(() => void vi.useFakeTimers());
afterEach(() => void vi.useRealTimers());

it("asks a server that has just started again until it answers", async () => {
  const ask = vi.fn(async () => undefined).mockRejectedValueOnce(new Error("503")).mockRejectedValueOnce(new Error("503"));
  const giveUp = vi.fn();
  askAgain(ask, giveUp);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ask).toHaveBeenCalledTimes(3);
  expect(giveUp).not.toHaveBeenCalled();
});

it("gives up after five tries, and at once when the page is gone", async () => {
  const ask = vi.fn(async () => Promise.reject(new Error("503")));
  const giveUp = vi.fn();
  askAgain(ask, giveUp);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ask).toHaveBeenCalledTimes(5);
  expect(giveUp).toHaveBeenCalledOnce();

  ask.mockClear();
  askAgain(ask)();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(ask).toHaveBeenCalledOnce();
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { LockdownBanner } from "../src/components/LockdownBanner.js";
import type { ParsecState } from "../src/types.js";
import { useFleetOrder } from "../src/useFleetOrder.js";

const NOW = Date.parse("2026-01-01T12:00:00.000Z");
const props = {
  busy: false,
  error: null,
  plain: false,
  onRestore: () => undefined,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("LockdownBanner", () => {
  it("renders nothing while the fleet is not in lockdown", () => {
    const { container } = render(<LockdownBanner {...props} lockdownActive={false} autoRestoreAt={null} />);
    expect(container.innerHTML).toBe("");
    expect(screen.queryByTestId("lockdown-banner")).toBeNull();
  });

  it("shows the lockdown notice with a live auto-restore countdown when lockdownActive is true", () => {
    const restoreAt = new Date(NOW + 90_000).toISOString();
    render(<LockdownBanner {...props} lockdownActive autoRestoreAt={restoreAt} />);
    const banner = screen.getByTestId("lockdown-banner");
    expect(banner.getAttribute("role")).toBe("status");
    expect(banner.textContent).toContain("Fleet is currently in 1-ledger Q-Day lockdown");
    expect(banner.textContent).toContain("LockdownError #100 by design");
    expect(banner.textContent).toContain("It auto-restores in ~90s");

    act(() => {
      vi.advanceTimersByTime(5_000);
    });
    expect(banner.textContent).toContain("It auto-restores in ~85s");

    act(() => {
      vi.advanceTimersByTime(90_000);
    });
    expect(banner.textContent).toContain("The auto-restore is being submitted now");
  });

  it("asks for a manual restore when no auto-restore is scheduled, and wires the button", () => {
    const onRestore = vi.fn();
    render(<LockdownBanner {...props} lockdownActive autoRestoreAt={null} onRestore={onRestore} />);
    expect(screen.getByTestId("lockdown-banner").textContent).toContain(
      "Click Restore Normal Fleet to return every vault to the treasury image."
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore Normal Fleet" }));
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it("uses plain wording, a busy state and shows errors", () => {
    render(<LockdownBanner {...props} lockdownActive plain busy error="Q-Day restore failed" autoRestoreAt={null} />);
    const banner = screen.getByTestId("lockdown-banner");
    expect(banner.textContent).toContain("The demo wallets are stopped for a moment");
    expect(banner.textContent).toContain("Q-Day restore failed");
    expect(banner.textContent).toContain("It ends by itself in a moment.");
    const button = screen.getByRole("button", { name: "Signing..." }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

describe("a page that opens while the demo is stopped", () => {
  it("looks again until the stop has ended, and then stops asking", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}")));
    const refresh = vi.fn(async () => undefined);
    const state = (lockdownActive: boolean) => ({ fleet: { lockdownActive } }) as ParsecState;
    const { rerender } = renderHook(({ now }) => useFleetOrder(now, refresh), { initialProps: { now: state(true) } });
    await act(() => vi.advanceTimersByTimeAsync(11_000));
    expect(refresh).toHaveBeenCalledTimes(2);
    rerender({ now: state(false) });
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(refresh).toHaveBeenCalledTimes(2);
    vi.unstubAllGlobals();
  });
});

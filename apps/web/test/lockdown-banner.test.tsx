import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LockdownBanner } from "../src/components/LockdownBanner.js";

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
      "Click Restore Normal Fleet to return all 3 vaults to the treasury image."
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore Normal Fleet" }));
    expect(onRestore).toHaveBeenCalledTimes(1);
  });

  it("uses plain wording, a busy state and shows errors", () => {
    render(<LockdownBanner {...props} lockdownActive plain busy error="Q-Day restore failed" autoRestoreAt={null} />);
    const banner = screen.getByTestId("lockdown-banner");
    expect(banner.textContent).toContain("All wallets are frozen for a moment");
    expect(banner.textContent).toContain("Q-Day restore failed");
    const button = screen.getByRole("button", { name: "Restoring..." }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
  });
});

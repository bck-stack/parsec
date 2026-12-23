import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { WaterfallBar } from "../src/components/WaterfallBar.js";
import type { BucketSnapshot } from "../src/types.js";

const BUCKETS: BucketSnapshot = {
  cold_pq: "70000000",
  tax_reserve: "20000000",
  agent_hot: "10000000",
  total_tracked: "100000000",
};

afterEach(() => {
  cleanup();
});

describe("WaterfallBar reserve labeling", () => {
  it("labels the 20% bucket Reserve with a Time-Locked Reserve tooltip and aria label", () => {
    const { container } = render(<WaterfallBar buckets={BUCKETS} />);
    expect(screen.getByText("Cold PQ")).toBeTruthy();
    expect(screen.getByText("Reserve")).toBeTruthy();
    expect(screen.getByText("Agent Hot")).toBeTruthy();
    expect(screen.getByTitle("Time-Locked Reserve (20%)")).toBeTruthy();
    expect(screen.getByRole("img").getAttribute("aria-label")).toContain("Time-Locked Reserve");
    expect(container.textContent).toContain("20%");
  });

  it("keeps the same Reserve label in the compact layout", () => {
    render(<WaterfallBar buckets={BUCKETS} compact />);
    expect(screen.getByText("Reserve")).toBeTruthy();
    expect(screen.getByTitle("Time-Locked Reserve (20%)")).toBeTruthy();
  });

  it("never shows the wire name or the old Ops (TaxReserve) label", () => {
    for (const compact of [false, true]) {
      const { container, unmount } = render(<WaterfallBar buckets={BUCKETS} compact={compact} />);
      const visible = container.textContent ?? "";
      const attrs = Array.from(container.querySelectorAll("[title],[aria-label]"))
        .map((el) => `${el.getAttribute("title") ?? ""} ${el.getAttribute("aria-label") ?? ""}`)
        .join(" ");
      for (const text of [visible, attrs]) {
        expect(text).not.toMatch(/TaxReserve|tax_reserve|Ops \(|\bOps\b/);
      }
      unmount();
    }
  });

  it("explains missing balances instead of rendering an empty bar", () => {
    render(<WaterfallBar buckets={null} />);
    expect(screen.getByText("Bucket balances unavailable.")).toBeTruthy();
  });
});

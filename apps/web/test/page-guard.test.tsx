import { Suspense, lazy } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PageGuard } from "../src/components/PageGuard.js";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("PageGuard", () => {
  it("offers to load the page again when a file of the page is gone", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const Gone = lazy(() => Promise.reject(new Error("Failed to fetch dynamically imported module")));
    const reload = vi.fn();
    render(
      <PageGuard reload={reload}>
        <Suspense>
          <Gone />
        </Suspense>
      </PageGuard>,
    );
    expect((await screen.findByTestId("page-guard")).textContent).toContain("nothing is lost");
    expect(printed).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Load the page again" }));
    expect(reload).toHaveBeenCalledOnce();
  });

  it("stays out of the way otherwise", () => {
    render(<PageGuard>content</PageGuard>);
    expect(screen.getByText("content")).toBeTruthy();
    expect(screen.queryByTestId("page-guard")).toBeNull();
  });
});

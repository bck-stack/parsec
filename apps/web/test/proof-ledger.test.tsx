import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { P30AuthProofCard } from "../src/components/ProofLedger.js";
import type { P30AuthVerification } from "../src/types.js";

function verification(overrides: Partial<P30AuthVerification> = {}): P30AuthVerification {
  return {
    txHash: "72a9fdb82c96c510aa00dc1131c5869a986b701363948dc411aab53a15e10369",
    ledger: 123456,
    txStatus: "SUCCESS",
    txVerifiedVia: "soroban-rpc",
    vaultId: "CB2GTMZQ5LA27LY7OURXXUDNL4RBGGFWWHF5WKU3JDJZ4ROH47AVZLUW",
    guardianParamSet: 65,
    guardianPkHashHex: "ab".repeat(32),
    guardianCommitmentMatches: true,
    enforcingCpuInstructions: 4_032_919,
    liveEnforcingCpuInstructions: 0,
    liveEnforcingSimulation: "SKIPPED",
    liveEnforcingError: "PARSEC_VAULT_GUARDIAN_SEED_HEX is not configured on this API",
    recordingModeBugConfirmed: true,
    recordingModeError: "HostError: Error(Context, InternalError) host.0.storage.try_borrow_mut failed",
    liveRpcVerified: true,
    submitted: false,
    xlmSpent: "0",
    latestLedger: 123500,
    elapsedMs: 420,
    ...overrides,
  };
}

function mockVerify(result: P30AuthVerification) {
  const fetchMock = vi.fn(async () => new Response(JSON.stringify(result), { status: 200 }));
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

/** Renders the card, presses the live re-verify button and returns the check rows. */
async function verifyRows(mode: "technical" | "plain" = "technical") {
  render(<P30AuthProofCard proof={undefined} mode={mode} />);
  fireEvent.click(screen.getByRole("button", { name: /Verify Live Proof on Testnet/ }));
  const result = await screen.findByTestId("p30-verify-result");
  return { result, rows: Array.from(result.querySelectorAll<HTMLLIElement>("li[data-check-status]")) };
}

const badge = (row: HTMLElement) => row.querySelector("span.mono-tabular.rounded")!;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("P30AuthProofCard live re-verify badges", () => {
  it("renders liveEnforcingSimulation SKIPPED as a neutral SKIPPED badge, never a red FAIL", async () => {
    const fetchMock = mockVerify(verification());
    const { result, rows } = await verifyRows();
    expect(fetchMock).toHaveBeenCalledWith("/api/demo/verify-p30-auth", expect.objectContaining({ method: "POST" }));
    expect(rows.map((r) => r.dataset.checkStatus)).toEqual(["pass", "pass", "skip", "pass"]);

    const enforcing = rows[2]!;
    expect(enforcing.textContent).toContain("Fresh enforcing-mode ML-DSA-65 simulation");
    expect(badge(enforcing).textContent).toBe("SKIPPED");
    expect(badge(enforcing).className).toContain("text-slate-300");
    expect(badge(enforcing).className).not.toContain("#EF4444");
    expect(within(result).queryByText("FAIL")).toBeNull();
    expect(within(result).getByText("VERIFIED LIVE ON TESTNET")).toBeTruthy();
    expect(screen.getByTestId("p30-skip-note").textContent).toMatch(/SKIPPED is not a failure/);
  });

  it("keeps SKIPPED neutral in plain mode too", async () => {
    mockVerify(verification());
    const { rows } = await verifyRows("plain");
    expect(rows[2]!.dataset.checkStatus).toBe("skip");
    expect(badge(rows[2]!).textContent).toBe("SKIPPED");
    expect(rows[2]!.textContent).toMatch(/guardian key stays offline by design/);
  });

  it("renders PASS (emerald) for a successful fresh enforcing-mode simulation", async () => {
    mockVerify(verification({ liveEnforcingSimulation: "SUCCESS", liveEnforcingCpuInstructions: 4_031_000, liveEnforcingError: null }));
    const { result, rows } = await verifyRows();
    expect(rows.map((r) => r.dataset.checkStatus)).toEqual(["pass", "pass", "pass", "pass"]);
    expect(badge(rows[2]!).textContent).toBe("PASS");
    expect(badge(rows[2]!).className).toContain("#10B981");
    expect(rows[2]!.textContent).toContain("4,031,000 CPU");
    expect(screen.queryByTestId("p30-skip-note")).toBeNull();
    expect(within(result).queryByText("SKIPPED")).toBeNull();
  });

  it("renders FAIL (red) only for a real failure", async () => {
    mockVerify(
      verification({
        liveEnforcingSimulation: "FAILED",
        liveEnforcingError: "HostError: Error(Auth, InvalidAction)",
        recordingModeBugConfirmed: false,
        recordingModeError: "HostError: Error(Contract, #7)",
        liveRpcVerified: false,
      })
    );
    const { result, rows } = await verifyRows();
    expect(rows.map((r) => r.dataset.checkStatus)).toEqual(["pass", "pass", "fail", "fail"]);
    expect(badge(rows[2]!).textContent).toBe("FAIL");
    expect(badge(rows[2]!).className).toContain("#EF4444");
    expect(rows[2]!.textContent).toContain("HostError: Error(Auth, InvalidAction)");
    expect(within(result).getByText("NOT VERIFIED")).toBeTruthy();
  });

  it("keeps the recording-mode row green once the RPC runs the upstream host fix", async () => {
    for (const mode of ["technical", "plain"] as const) {
      mockVerify(verification({ recordingModeBugConfirmed: false, recordingModeError: null }));
      const { rows } = await verifyRows(mode);
      expect(rows[3]!.dataset.checkStatus).toBe("pass");
      expect(rows[3]!.textContent).toMatch(mode === "plain" ? /Works: this node runs the fix/ : /upstream fix/);
      cleanup();
    }
  });

  it("shows the API error instead of badges when verification is unavailable", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "RPC unreachable" }), { status: 502 })));
    render(<P30AuthProofCard proof={undefined} />);
    fireEvent.click(screen.getByRole("button", { name: /Verify Live Proof on Testnet/ }));
    await waitFor(() => expect(screen.getByText("RPC unreachable")).toBeTruthy());
    expect(screen.queryByTestId("p30-verify-result")).toBeNull();
  });
});

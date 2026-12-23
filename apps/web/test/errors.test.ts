import { describe, expect, it } from "vitest";
import { friendlyBlockNote } from "../src/errors.js";

describe("friendlyBlockNote", () => {
  it("maps #11 VelocityLimitExceeded to a friendly cooldown message", () => {
    const note = friendlyBlockNote("TreasuryError::VelocityLimitExceeded");
    expect(note).toBe("Cooldown active: wait a few seconds before the next live spend.");
    expect(friendlyBlockNote("VelocityLimitExceeded")).toBe(note);
  });

  it("maps #13 PerTxCapExceeded to an expected, by-design block", () => {
    const note = friendlyBlockNote("TreasuryError::PerTxCapExceeded");
    expect(note).toMatch(/^Blocked by design/);
    expect(note).toMatch(/per-transaction USD cap/);
    expect(note).toMatch(/before any token moves/);
  });

  it("maps #100 FleetEmergencyLockdown to the lockdown note with the restore hint", () => {
    const note = friendlyBlockNote("LockdownError::FleetEmergencyLockdown");
    expect(note).toMatch(/Q-Day lockdown/);
    expect(note).toMatch(/Restore Normal Fleet/);
    expect(note).toMatch(/auto-restore/);
  });

  it("uses the reserve naming of the UI and never an error-looking label", () => {
    const note = friendlyBlockNote("TreasuryError::InsufficientBucketBalance") ?? "";
    expect(note).toContain("Time-Locked Reserve");
    expect(note).not.toMatch(/TaxReserve|Ops \(/);
  });

  it("returns null for unknown or empty error names", () => {
    expect(friendlyBlockNote("TreasuryError::RecipientNotAllowlisted")).toBeNull();
    expect(friendlyBlockNote("")).toBeNull();
    expect(friendlyBlockNote(null)).toBeNull();
    expect(friendlyBlockNote(undefined)).toBeNull();
  });
});

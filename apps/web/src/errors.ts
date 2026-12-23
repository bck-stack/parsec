/**
 * Calm notes for on-chain blocks that a visitor of the shared demo can hit through timing or
 * another visitor's actions, not through a bug. Keyed by the contract error variant
 * (`TreasuryError::VelocityLimitExceeded`, `LockdownError::FleetEmergencyLockdown`, ...).
 */
const NOTES: Record<string, string> = {
  VelocityLimitExceeded: "Cooldown active: wait a few seconds before the next live spend.",
  InsufficientBucketBalance:
    "Agent Hot is empty right now. The Cold PQ vault and the Time-Locked Reserve stay out of the agent's reach by design; the next live spend refills Agent Hot from the sponsor automatically.",
  FleetEmergencyLockdown:
    "The fleet is in its 1-ledger Q-Day lockdown, so every vault rejects agent calls by design. Click Restore Normal Fleet or wait for the auto-restore.",
};

/** Returns the friendly note for `errorName` (for example `TreasuryError::VelocityLimitExceeded`), or null. */
export function friendlyBlockNote(errorName: string | null | undefined): string | null {
  if (!errorName) return null;
  const variant = errorName.includes("::") ? errorName.slice(errorName.lastIndexOf("::") + 2) : errorName;
  return NOTES[variant] ?? null;
}

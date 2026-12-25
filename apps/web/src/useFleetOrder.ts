import { useEffect, useState } from "react";
import type { ParsecState } from "./types.js";

export interface FleetOrderResult {
  action: "lockdown" | "restore";
  signedBy: string;
  txHash: string;
  explorerUrl: string;
  cpuInstructions: number;
  ed25519BaselineCpu: number;
  fleetVaultsLocked: number;
}

const LOOK_AGAIN_MS = 5_000;

/**
 * The one order that stops the demo fleet, and the one that starts it again. The guardian key stays on
 * the API server (PARSEC_FLEET_GUARDIAN_SEED_HEX); this bundle never contains it.
 */
export function useFleetOrder(state: ParsecState | null, refresh: () => Promise<void>) {
  const lockdownActive = Boolean(state?.fleet?.lockdownActive);
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<FleetOrderResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** ISO time of the scheduled demo auto-restore (lockdown signed with the server guardian key). */
  const [autoRestoreAt, setAutoRestoreAt] = useState<string | null>(null);

  // When the page opens on a locked fleet, show the pending demo auto-restore time (if any).
  useEffect(() => {
    if (!lockdownActive) {
      setAutoRestoreAt(null);
      return;
    }
    let cancelled = false;
    fetch("/api/demo/qday-auto-restore")
      .then((r) => (r.ok ? r.json() : null))
      .then((s: { restoreAt?: string | null } | null) => {
        if (!cancelled && s?.restoreAt) setAutoRestoreAt(s.restoreAt);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [lockdownActive]);

  // The stop ends by itself, or another visitor ends it. The page learns of either only by asking.
  useEffect(() => {
    if (!lockdownActive) return;
    const t = setInterval(() => void refresh(), LOOK_AGAIN_MS);
    return () => clearInterval(t);
  }, [lockdownActive, refresh]);

  /**
   * Shared demo lockdown / restore. The API signs `fleet_lock` / `fleet_rest` with its server-held
   * Testnet guardian key (and nothing else), so a public visitor can never sign
   * `pq_rotate_guardian`, `pq_withdraw` or `propose_fleet_upgrade` for the shared fleet.
   */
  const send = async (restore: boolean) => {
    if (!state?.contracts.fleetManagerId || !state.fleet) {
      setError("Fleet Manager contract is not loaded yet.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(restore ? "/api/qday/restore" : "/api/qday/lockdown", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ useDemoGuardian: true }),
      });
      const body = await res.json();
      if (!restore && res.status === 409 && body.code === "FleetAlreadyLocked") {
        // Someone else already locked the shared fleet: show its pending restore, not an error.
        setAutoRestoreAt(typeof body.restoreAt === "string" ? body.restoreAt : null);
        await refresh();
        return;
      }
      if (!restore && res.status === 429 && body.code === "LockdownCooldownActive") {
        throw new Error(
          `The shared fleet was restored moments ago; the demo lockdown is available again in ${body.retryAfterSecs ?? "a few"}s.`
        );
      }
      if (!res.ok) {
        throw new Error(body.error || "Q-Day transaction failed");
      }
      setResult({
        action: restore ? "restore" : "lockdown",
        signedBy: body.signedBy === "server-guardian" ? "API server guardian (ML-DSA-65)" : "caller",
        txHash: body.txHash,
        explorerUrl: body.explorerUrl,
        cpuInstructions: body.cpuInstructions,
        ed25519BaselineCpu: body.ed25519BaselineCpu,
        fleetVaultsLocked: body.fleetVaultsLocked,
      });
      setAutoRestoreAt(restore ? null : typeof body.autoRestoreAt === "string" ? body.autoRestoreAt : null);
      await refresh();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Q-Day action failed");
    } finally {
      setBusy(false);
    }
  };

  return { busy, result, error, autoRestoreAt, lockdownActive, stop: () => send(false), restore: () => send(true) };
}

export type FleetOrders = ReturnType<typeof useFleetOrder>;

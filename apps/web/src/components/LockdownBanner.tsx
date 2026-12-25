import { useEffect, useState } from "react";

interface LockdownBannerProps {
  /** Live `fleet.lockdownActive`; the banner renders nothing while the fleet is normal. */
  lockdownActive: boolean;
  /** ISO time of the pending server auto-restore, or null when none is scheduled. */
  autoRestoreAt: string | null;
  busy: boolean;
  error: string | null;
  plain: boolean;
  onRestore: () => void;
}

/**
 * Calm, page-wide notice while the shared fleet is locked down, so a visitor who arrives after
 * someone else pressed the kill switch reads `#100` as the demo working, not as a broken app.
 */
export function LockdownBanner({ lockdownActive, autoRestoreAt, busy, error, plain, onRestore }: LockdownBannerProps) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!lockdownActive) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [lockdownActive]);
  if (!lockdownActive) return null;
  const secs = autoRestoreAt ? Math.max(0, Math.ceil((Date.parse(autoRestoreAt) - now) / 1000)) : null;
  const restoreText = plain
    ? secs
      ? `It ends by itself in about ${secs} seconds.`
      : "It ends by itself in a moment."
    : secs === null
      ? "Click Restore Normal Fleet to return every vault to the treasury image."
      : secs > 0
        ? `It auto-restores in ~${secs}s, or click Restore Normal Fleet.`
        : "The auto-restore is being submitted now; you can also click Restore Normal Fleet.";
  return (
    <section
      data-testid="lockdown-banner"
      role="status"
      aria-live="polite"
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[#F59E0B]/50 bg-[#F59E0B]/[0.08] px-4 py-3 text-xs"
    >
      <div className="min-w-0 space-y-0.5">
        <div className="font-semibold text-[#F59E0B]">
          {plain ? "The demo wallets are stopped for a moment" : "Fleet is currently in 1-ledger Q-Day lockdown"}
        </div>
        <p className="max-w-4xl text-slate-300">
          {plain
            ? "Somebody pressed the stop button of this shared demo, so every payment is refused until it ends. Wallets that you opened yourself go on. "
            : "Someone triggered the shared kill switch, so every vault answers agent calls with LockdownError #100 by design; nothing is broken. "}
          {restoreText}
        </p>
        {error && <p className="text-[#EF4444]">{error}</p>}
      </div>
      <button
        type="button"
        disabled={busy}
        onClick={onRestore}
        className="whitespace-nowrap rounded-lg border border-[#10B981]/60 bg-[#10B981]/10 px-3 py-1.5 font-semibold text-[#10B981] hover:bg-[#10B981]/20 disabled:opacity-50"
      >
        {plain ? (busy ? "Signing..." : "Let them pay again") : busy ? "Restoring..." : "Restore Normal Fleet"}
      </button>
    </section>
  );
}

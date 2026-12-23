import { useState } from "react";
import type { UiMode } from "../copy.js";
import type { ParsecState } from "../types.js";
import { contractUrl, shortHash } from "../format.js";

interface FleetTopologyProps {
  state: ParsecState | null;
  mode: UiMode;
  /** True until the first `/api/state` response arrives; renders a neutral skeleton instead of "not deployed". */
  loading?: boolean;
}

const EMERALD = "#10B981";
const CRIMSON = "#EF4444";
const AMBER = "#F59E0B";
const NEUTRAL = "#94A3B8";

/**
 * CAP-85 fleet graph: ParsecFleetManager -> ExternalRef(tag) -> Vault Alpha / Beta / Gamma.
 * In normal mode every pointer resolves to `parsec_treasury.wasm` (emerald). After a Q-Day
 * lockdown the single shared pointer resolves to `parsec_lockdown_wasm.wasm` (crimson).
 */
export function FleetTopology({ state, mode, loading = false }: FleetTopologyProps) {
  const [hovered, setHovered] = useState<number | null>(null);
  const plain = mode === "plain";
  const pending = loading && !state;
  const locked = Boolean(state?.fleet?.lockdownActive);
  const tone = pending ? NEUTRAL : locked ? CRIMSON : EMERALD;
  const tag = state?.fleet?.tag || "parsec-fleet-v1";
  const activeHash = state?.fleet?.activeWasmHash;
  const wasmName = locked ? "parsec_lockdown_wasm.wasm" : "parsec_treasury.wasm";
  const vaults = state?.vaults ?? [];
  const nodes = [0, 1, 2].map((i) => vaults[i]);
  const xs = [110, 320, 530];
  const fleetSize = state?.fleet?.fleetSize ?? state?.fleetSize ?? 3;
  const extraVaults = Math.max(0, fleetSize - 3);
  const lockdownCpu = state?.fleetLockdownCpu ?? null;

  const pointerLabel = pending
    ? "Loading live Testnet state..."
    : plain
      ? locked
        ? `Shared Safety Controller → All ${fleetSize} Wallets Frozen`
        : `Shared Safety Controller → All ${fleetSize} Wallets`
      : `ExternalRef("${tag}") → ${wasmName}`;
  const statusLabel = pending
    ? "LOADING"
    : plain
      ? locked
        ? "ALL WALLETS FROZEN"
        : "ALL WALLETS ACTIVE"
      : locked
        ? "QUANTUM LOCKDOWN"
        : "FLEET NORMAL";

  return (
    <section className="rounded-xl border border-slate-800 bg-[#0D111A] p-5" data-testid="fleet-topology">
      <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold tracking-wide text-[#F4F1EA]">
            {plain ? "Protected Wallet Fleet (1-Click Freeze)" : "CAP-85 Fleet Topology"}
          </h2>
          {plain ? (
            <p className="text-xs text-slate-400">
              One shared safety controller runs all {fleetSize} wallets, so a single signed switch freezes them together.
            </p>
          ) : (
            <p className="text-xs text-slate-400">
              One shared <code className="mono-tabular text-slate-300">ExternalRef</code> pointer drives all {fleetSize} vault
              executables.
            </p>
          )}
        </div>
        <div
          className="flex shrink-0 flex-wrap items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px]"
          style={{ borderColor: `${tone}66`, backgroundColor: `${tone}14`, color: tone }}
        >
          <span className="h-1.5 w-1.5 rounded-full" style={{ backgroundColor: tone }} />
          <span className="whitespace-nowrap font-semibold">{statusLabel}</span>
          {!pending && (
            <>
              <span className="text-slate-400">·</span>
              {plain ? (
                <span className="whitespace-nowrap">{locked ? "spending stopped" : "normal spending rules"}</span>
              ) : (
                <>
                  <span className="mono-tabular whitespace-nowrap">{wasmName}</span>
                  <span className="mono-tabular whitespace-nowrap text-slate-400">{shortHash(activeHash, 6, 4)}</span>
                </>
              )}
              <span className="whitespace-nowrap text-slate-400">
                {plain ? `· 1 step freezes all ${fleetSize}` : `· O(1) · freezes all ${fleetSize} in one ledger`}
              </span>
            </>
          )}
        </div>
      </div>

      <svg
        viewBox="0 0 640 250"
        className="h-auto w-full"
        role="img"
        aria-label={
          pending
            ? "Fleet map loading live Testnet state"
            : plain
              ? `Shared safety controller for ${fleetSize} wallets`
              : `Fleet manager pointing to ${wasmName} for ${fleetSize} vaults`
        }
      >
        {/* Manager -> ExternalRef */}
        <line x1="320" y1="52" x2="320" y2="98" stroke={AMBER} strokeWidth="2" strokeOpacity="0.7" />

        {/* ExternalRef -> vaults */}
        {xs.map((x, i) => (
          <path
            key={`edge-${i}`}
            d={`M320 132 C 320 165, ${x} 160, ${x} 188`}
            fill="none"
            stroke={tone}
            strokeWidth={hovered === i ? 3 : 2}
            strokeOpacity={hovered === null || hovered === i ? 0.95 : 0.35}
            className={pending ? undefined : "topology-flow"}
          />
        ))}

        {/* Fleet manager node */}
        <a
          href={state?.contracts.fleetManagerId ? contractUrl(state.contracts.fleetManagerId) : undefined}
          target="_blank"
          rel="noreferrer"
        >
          <rect x="150" y="10" width="340" height="42" rx="10" fill="#111622" stroke={AMBER} strokeOpacity="0.7" />
          <text x="320" y="29" textAnchor="middle" fill="#F4F1EA" fontSize="12" fontWeight="600">
            {plain ? "Parsec Fleet Manager" : "ParsecFleetManager"}
          </text>
          <text x="320" y="44" textAnchor="middle" fill="#A1AEC2" fontSize="9.5" className="mono-tabular">
            {pending ? "loading..." : shortHash(state?.contracts.fleetManagerId, 6, 6)} ·{" "}
            {plain ? "Master Safety Key (Post-Quantum)" : "ML-DSA-65 guardian"}
          </text>
        </a>

        {/* ExternalRef pointer node */}
        <rect x="95" y="98" width="450" height="34" rx="17" fill="#090C12" stroke={tone} strokeOpacity="0.9" />
        <text x="320" y="119" textAnchor="middle" fill={tone} fontSize="10.5" className="mono-tabular">
          {pointerLabel}
        </text>

        {/* Vault nodes */}
        {nodes.map((v, i) => {
          const x = xs[i] ?? 0;
          const name = v?.name ?? ["Vault Alpha", "Vault Beta", "Vault Gamma"][i];
          const imageLocked = v?.isLockdownImage ?? locked;
          const nodeTone = pending ? NEUTRAL : imageLocked ? CRIMSON : EMERALD;
          const statusText = pending
            ? "loading live state..."
            : `${v ? shortHash(v.contractId, 6, 6) : "not deployed"} · ${
                imageLocked ? (plain ? "FROZEN" : "LOCKED") : "ACTIVE"
              }`;
          return (
            <a
              key={`vault-${i}`}
              href={v ? contractUrl(v.contractId) : undefined}
              target="_blank"
              rel="noreferrer"
              onMouseEnter={() => setHovered(i)}
              onMouseLeave={() => setHovered(null)}
              onFocus={() => setHovered(i)}
              onBlur={() => setHovered(null)}
            >
              <rect
                x={x - 92}
                y="188"
                width="184"
                height="52"
                rx="10"
                fill="#111622"
                stroke={nodeTone}
                strokeWidth={hovered === i ? 2 : 1.25}
              />
              <circle cx={x - 74} cy="207" r="4" fill={nodeTone} />
              <text x={x - 62} y="211" fill="#F4F1EA" fontSize="12" fontWeight="600">
                {name}
              </text>
              <text x={x - 78} y="229" fill="#A1AEC2" fontSize="9.5" className="mono-tabular">
                {statusText}
              </text>
            </a>
          );
        })}
      </svg>
      <div
        className="mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-slate-800 bg-[#090C12] px-3 py-2 text-[11px]"
        data-testid="fleet-25-proof"
      >
        <span className="font-semibold text-[#F4F1EA]">
          {fleetSize} vaults frozen in 1 ledger
          {extraVaults > 0 ? (
            <span className="font-normal text-slate-400"> · Alpha, Beta, Gamma shown + {extraVaults} more on the same pointer</span>
          ) : null}
        </span>
        {lockdownCpu ? (
          <span className="mono-tabular text-slate-400">
            live CPU: {lockdownCpu.vaults3.toLocaleString("en-US")} @ 3 vaults vs{" "}
            {lockdownCpu.vaults25.toLocaleString("en-US")} @ {fleetSize} vaults (O(1))
          </span>
        ) : null}
      </div>
    </section>
  );
}

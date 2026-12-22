import { formatInt } from "../format.js";

/** Soroban per-transaction CPU instruction limit. */
export const SOROBAN_TX_CPU_LIMIT = 100_000_000;

interface CpuCostComparisonProps {
  /** Real ML-DSA-65 enforcing CPU instructions (live tx or `mldsaLockdownCpuInstructions`). */
  mldsaCpu: number;
  /** Where the ML-DSA-65 figure came from (shown as the row caption). */
  mldsaSource: string;
  ed25519BaselineCpu: number;
}

function pct(n: number): string {
  return `${((n / SOROBAN_TX_CPU_LIMIT) * 100).toFixed(1)}%`;
}

export function CpuCostComparison({ mldsaCpu, mldsaSource, ed25519BaselineCpu }: CpuCostComparisonProps) {
  const rows = [
    {
      label: "ML-DSA-65 enforcing CPU",
      caption: mldsaSource,
      value: mldsaCpu,
      color: "bg-[#F59E0B]",
      text: "text-[#F59E0B]",
    },
    {
      label: "Ed25519 baseline",
      caption: "approximate classical auth cost",
      value: ed25519BaselineCpu,
      color: "bg-slate-400",
      text: "text-slate-300",
    },
    {
      label: "Soroban tx budget",
      caption: "per-transaction CPU instruction limit",
      value: SOROBAN_TX_CPU_LIMIT,
      color: "bg-[#10B981]/40",
      text: "text-[#10B981]",
    },
  ];
  const ratio = ed25519BaselineCpu > 0 && mldsaCpu > 0 ? mldsaCpu / ed25519BaselineCpu : null;

  return (
    <div className="space-y-3 rounded-lg border border-slate-800 bg-[#090C12] p-4">
      <div className="flex items-baseline justify-between">
        <h3 className="text-xs font-semibold uppercase tracking-wider text-slate-400">
          CPU cost vs. Soroban budget
        </h3>
        {mldsaCpu > 0 ? (
          <span className="mono-tabular text-xs text-[#F59E0B]">
            {pct(mldsaCpu)} of tx limit{ratio ? ` · ${ratio.toFixed(1)}x Ed25519` : ""}
          </span>
        ) : (
          <span className="text-xs text-slate-400">No measurement yet</span>
        )}
      </div>
      {rows.map((r) => {
        const width = r.value > 0 ? Math.max((r.value / SOROBAN_TX_CPU_LIMIT) * 100, 0.6) : 0;
        return (
          <div key={r.label} className="space-y-1">
            <div className="flex items-baseline justify-between text-xs">
              <span className="text-slate-300">
                {r.label} <span className="text-[10px] text-slate-400">{r.caption}</span>
              </span>
              <span className={`mono-tabular ${r.text}`}>
                {r.value > 0 ? `${formatInt(r.value)} insns · ${pct(r.value)}` : "-"}
              </span>
            </div>
            <div className="h-2 w-full overflow-hidden rounded-full bg-slate-800/80">
              <div
                className={`${r.color} h-full rounded-full transition-[width] duration-700 ease-out`}
                style={{ width: `${width}%` }}
              />
            </div>
          </div>
        );
      })}
    </div>
  );
}

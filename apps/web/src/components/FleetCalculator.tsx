import { useMemo, useState } from "react";
import {
  FLEET_CALCULATOR_LIMITS,
  PQ_ALGORITHMS,
  type PqAlgorithm,
  clampFleetInput,
  computeFleetExposure,
} from "@parsec/sdk/browser";
import type { UiMode } from "../copy.js";
import { formatInt } from "../format.js";

const L = FLEET_CALCULATOR_LIMITS;
const ALG_LABEL: Record<PqAlgorithm, string> = {
  "ml-dsa-44": "ML-DSA-44",
  "ml-dsa-65": "ML-DSA-65",
  "ml-dsa-87": "ML-DSA-87",
};

const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 2 })}`;

type NumericField = "agents" | "treasuryUsd" | "perTxCapUsd";

function SliderField({
  id,
  label,
  value,
  field,
  prefix,
  onChange,
}: {
  id: string;
  label: string;
  value: number;
  field: NumericField;
  prefix?: string;
  onChange: (v: number) => void;
}) {
  const lim = L[field];
  const [text, setText] = useState<string | null>(null);
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <label htmlFor={`${id}-range`} className="truncate text-xs text-slate-400">
          {label}
        </label>
        <div className="flex items-center gap-1">
          {prefix && <span className="mono-tabular text-xs text-slate-400">{prefix}</span>}
          <input
            id={`${id}-input`}
            data-testid={`calc-${field}-input`}
            type="text"
            inputMode="numeric"
            aria-label={`${label} value`}
            value={text ?? String(value)}
            onChange={(e) => {
              setText(e.target.value);
              const n = Number(e.target.value.replace(/[,\s$]/g, ""));
              if (e.target.value.trim() !== "" && Number.isFinite(n) && n >= lim.min && n <= lim.max) onChange(clampFleetInput(field, n));
            }}
            onBlur={() => {
              if (text !== null) {
                onChange(clampFleetInput(field, Number(text.replace(/[,\s$]/g, ""))));
                setText(null);
              }
            }}
            className="mono-tabular w-20 rounded-md border border-slate-700 bg-[#090C12] px-2 py-0.5 text-right text-xs text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none"
          />
        </div>
      </div>
      <input
        id={`${id}-range`}
        data-testid={`calc-${field}`}
        type="range"
        min={lim.min}
        max={lim.max}
        step={lim.step}
        value={value}
        onChange={(e) => {
          setText(null);
          onChange(clampFleetInput(field, Number(e.target.value)));
        }}
        className="w-full accent-[#F59E0B]"
      />
      <div className="mono-tabular flex justify-between text-[10px] text-slate-400">
        <span>
          {prefix}
          {formatInt(lim.min)}
        </span>
        <span>
          {prefix}
          {formatInt(lim.max)}
        </span>
      </div>
    </div>
  );
}

/** Interactive fleet risk math: per-tx cap exposure, CAP-85 freeze latency, ML-DSA storage savings. */
export function FleetCalculator({ mode, xlmPriceUsd }: { mode: UiMode; xlmPriceUsd: number | null }) {
  const [agents, setAgents] = useState<number>(L.agents.default);
  const [treasuryUsd, setTreasuryUsd] = useState<number>(L.treasuryUsd.default);
  const [perTxCapUsd, setPerTxCapUsd] = useState<number>(L.perTxCapUsd.default);
  const [alg, setAlg] = useState<PqAlgorithm>(L.alg.default);
  const plain = mode === "plain";

  const r = useMemo(
    () => computeFleetExposure({ agents, treasuryUsd, perTxCapUsd, alg, xlmPriceUsd }),
    [agents, treasuryUsd, perTxCapUsd, alg, xlmPriceUsd]
  );

  return (
    <div className="space-y-4" data-testid="fleet-calculator">
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <SliderField id="calc-agents" label="AI agents in fleet" field="agents" value={agents} onChange={setAgents} />
        <SliderField
          id="calc-treasury"
          label="Total treasury (USD)"
          field="treasuryUsd"
          prefix="$"
          value={treasuryUsd}
          onChange={setTreasuryUsd}
        />
        <SliderField
          id="calc-cap"
          label="Per-transaction cap (USD)"
          field="perTxCapUsd"
          prefix="$"
          value={perTxCapUsd}
          onChange={setPerTxCapUsd}
        />
        <div className="min-w-0 space-y-1.5">
          <div className="text-xs text-slate-400">{plain ? "Quantum-safe guardian key" : "Guardian key level"}</div>
          <div className="grid grid-cols-3 gap-1 rounded-lg border border-slate-700 bg-[#090C12] p-1" role="radiogroup" aria-label="Guardian key level">
            {PQ_ALGORITHMS.map((a) => (
              <button
                key={a}
                type="button"
                role="radio"
                aria-checked={alg === a}
                data-testid={`calc-alg-${a}`}
                onClick={() => setAlg(a)}
                className={`mono-tabular truncate rounded-md px-1 py-1 text-[11px] font-semibold ${
                  alg === a ? "bg-[#F59E0B] text-[#090C12]" : "text-slate-300 hover:bg-slate-800"
                }`}
              >
                {ALG_LABEL[a]}
              </button>
            ))}
          </div>
          <div className="text-[10px] text-slate-400">NIST FIPS 204 level 2 / 3 / 5</div>
        </div>
      </div>

      <div className="grid gap-3 lg:grid-cols-3">
        <div className="min-w-0 space-y-2 rounded-lg border border-slate-800 bg-[#090C12] p-3">
          <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
            {plain ? "Worst loss from one bad call" : "Worst-case single-call loss"}
          </div>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
            <span className="text-slate-400">Without Parsec</span>
            <span className="mono-tabular text-base font-semibold text-[#EF4444]" data-testid="calc-loss-without">
              {usd(r.loss.withoutParsecUsd)}
            </span>
            <span className="text-slate-400">{"->"}</span>
            <span className="text-slate-400">With Parsec</span>
            <span className="mono-tabular text-base font-semibold text-[#10B981]" data-testid="calc-loss-with">
              {usd(r.loss.withParsecUsd)}
            </span>
          </div>
          <div className="mono-tabular text-sm font-semibold text-[#10B981]" data-testid="calc-exposure-reduction">
            {r.loss.reductionPct.toFixed(1)}% exposure reduction
          </div>
          <p className="text-[11px] text-slate-400">
            {plain
              ? "The vault checks the dollar cap before any money moves."
              : "agent_spend converts via SEP-40 and aborts with TreasuryError::PerTxCapExceeded (#13) before any transfer."}{" "}
            {r.loss.capInXlm !== null && xlmPriceUsd !== null ? (
              <span className="mono-tabular text-slate-300" data-testid="calc-cap-xlm">
                Cap = {r.loss.capInXlm.toLocaleString("en-US", { maximumFractionDigits: 2 })} XLM at live Reflector $
                {xlmPriceUsd.toFixed(4)}.
              </span>
            ) : null}
          </p>
          <p className="text-[11px] text-slate-400">
            All {agents} agents compromised at once, one call each: at most{" "}
            <span className="mono-tabular text-slate-300">{usd(r.loss.allAgentsOneCallUsd)}</span>.
          </p>
        </div>

        <div className="min-w-0 space-y-2 rounded-lg border border-slate-800 bg-[#090C12] p-3">
          <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
            {plain ? "Time to freeze every wallet" : "Emergency freeze latency"}
          </div>
          <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
            <span className="mono-tabular text-base font-semibold text-[#EF4444]" data-testid="calc-freeze-without">
              {r.freeze.withoutParsecTxs} {r.freeze.withoutParsecTxs === 1 ? "tx" : "txs"}
            </span>
            <span className="text-slate-400">(~{r.freeze.withoutParsecSeconds} s)</span>
            <span className="text-slate-400">{"->"}</span>
            <span className="mono-tabular text-base font-semibold text-[#10B981]" data-testid="calc-freeze-with">
              1 ledger (~{r.freeze.withParsecSeconds}s)
            </span>
          </div>
          <div className="mono-tabular text-sm font-semibold text-[#10B981]" data-testid="calc-freeze-saved">
            {r.freeze.txsSaved} fewer {r.freeze.txsSaved === 1 ? "transaction" : "transactions"}
          </div>
          <p className="text-[11px] text-slate-400">
            {plain
              ? `Without a shared switch you send ${agents} separate vault transactions, one after another. Parsec flips one switch for all of them.`
              : `${agents} separate vault upgrades from one guardian account (one ledger each) vs one activate_fleet_lockdown that repoints the shared CAP-85 ExternalRef for every vault.`}
          </p>
        </div>

        <div className="min-w-0 space-y-2 rounded-lg border border-slate-800 bg-[#090C12] p-3">
          <div className="text-[11px] font-medium uppercase tracking-wide text-slate-400">
            {plain ? "Quantum-safe key storage" : "Post-quantum on-chain storage"}
          </div>
          <div className="mono-tabular flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs">
            <span className="text-slate-400">
              {agents} x {formatInt(r.storage.pkBytes)} B ={" "}
              <span className="font-semibold text-[#EF4444]" data-testid="calc-storage-raw">
                {formatInt(r.storage.rawBytesTotal)} B
              </span>
            </span>
            <span className="text-slate-400">{"->"}</span>
            <span className="text-slate-400">
              {agents} x 36 B ={" "}
              <span className="font-semibold text-[#10B981]" data-testid="calc-storage-commit">
                {formatInt(r.storage.commitmentBytesTotal)} B
              </span>
            </span>
          </div>
          <div className="mono-tabular text-sm font-semibold text-[#10B981]" data-testid="calc-storage-saved">
            {r.storage.savedPct.toFixed(1)}% saved ({formatInt(r.storage.savedBytesTotal)} B)
          </div>
          <p className="text-[11px] text-slate-400">
            {plain
              ? "Vaults keep a 36-byte fingerprint of each guardian key instead of the full key, so storage rent stays small."
              : `${ALG_LABEL[alg]} raw public key vs the 36-byte PqKeyCommitment (param_set u32 + sha256 pk_hash) stored per vault.`}
          </p>
        </div>
      </div>
    </div>
  );
}

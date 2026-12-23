import { useState } from "react";
import { buildPqWithdrawPayloadHash, bytesToHex } from "@parsec/sdk/browser";
import type { UiMode } from "../copy.js";
import { formatInt, shortHash } from "../format.js";
import type { ParsecState, RedteamResult, SimulateSpendResult } from "../types.js";

type CheckStatus = "IDLE" | "RUNNING" | "PASS" | "FAIL";

/** A check result worded for both display modes, so toggling Plain / Technical re-labels finished runs. */
interface Detail {
  plain: string;
  technical: string;
}

interface CheckRow {
  status: CheckStatus;
  detail: Detail;
  ms: number | null;
}

const CHECK_LABELS: Record<UiMode, string[]> = {
  technical: [
    "Reflector SEP-40 price guard (XLM + USDC)",
    "Bounded agent spend allowed (2 XLM)",
    "Over-cap agent spend blocked (20 XLM)",
    "Prompt-injected unlisted recipient blocked",
    "Offline recovery pq_withdraw hash parity",
  ],
  plain: [
    "Live price check (XLM + USDC)",
    "Small agent payment allowed (2 XLM)",
    "Over-limit agent payment blocked (20 XLM)",
    "Payment to an unknown address blocked",
    "Offline withdraw file matches on-chain",
  ],
};
const CHECK_COUNT = CHECK_LABELS.technical.length;

const USDC_BAND: [number, number] = [0.98, 1.02];

function same(text: string): Detail {
  return { plain: text, technical: text };
}

function idleRows(): CheckRow[] {
  return Array.from({ length: CHECK_COUNT }, () => ({ status: "IDLE" as const, detail: same("-"), ms: null }));
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as T & { error?: string };
  if (!res.ok) {
    throw new Error(data.error || `${url} returned HTTP ${res.status}`);
  }
  return data;
}

function shortCode(errorCode: string): string {
  return errorCode.replace("ContractError ", "");
}

/**
 * Runs 5 read-only checks against the live Testnet deployment: Soroban simulations and a
 * local hash recomputation. Nothing is submitted, so 0 XLM is spent and the fleet stays NORMAL.
 */
export function LiveSelfTest({ mode }: { mode: UiMode }) {
  const plain = mode === "plain";
  const labels = CHECK_LABELS[mode];
  const [rows, setRows] = useState<CheckRow[]>(idleRows);
  const [running, setRunning] = useState(false);
  const [summary, setSummary] = useState<{ passed: number; totalMs: number } | null>(null);

  const update = (idx: number, patch: Partial<CheckRow>) =>
    setRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));

  const run = async () => {
    setRunning(true);
    setSummary(null);
    setRows(idleRows());
    let state: ParsecState | null = null;

    const checks: Array<() => Promise<Detail>> = [
      async () => {
        const res = await fetch("/api/state");
        if (!res.ok) throw new Error(`/api/state returned HTTP ${res.status}`);
        state = (await res.json()) as ParsecState;
        const xlm = state.priceGuard?.priceUsd ?? 0;
        const usdc = state.usdcPriceGuard?.priceUsd ?? null;
        if (!(xlm > 0)) throw new Error("XLM/USD price guard returned no live price");
        if (usdc === null) throw new Error("USDC/USD price guard returned no live price");
        if (usdc < USDC_BAND[0] || usdc > USDC_BAND[1]) {
          throw new Error(`USDC/USD $${usdc.toFixed(4)} is outside the $0.98 to $1.02 depeg band`);
        }
        const ledger = state.latestLedger ?? "-";
        return {
          technical: `XLM $${xlm.toFixed(4)} · USDC $${usdc.toFixed(4)} (depeg band $0.98 to $1.02) · ledger ${ledger}`,
          plain: `XLM $${xlm.toFixed(4)} · USDC $${usdc.toFixed(4)} (safe band $0.98 to $1.02) · block ${ledger}`,
        };
      },
      async () => {
        const r = await postJson<SimulateSpendResult>("/api/demo/simulate-spend", { amountXlm: 2 });
        if (!r.allowed) throw new Error(`Expected allowed, got ${r.errorName} (${shortCode(r.errorCode)})`);
        const usd = r.estimatedUsd ?? 0;
        if (usd > r.capUsd) throw new Error(`Allowed spend $${usd.toFixed(4)} exceeds the $${r.capUsd.toFixed(2)} cap`);
        return {
          technical: `ALLOWED · $${usd.toFixed(4)} SEP-40 (usd_e7 ${formatInt(r.usdE7)}) <= $${r.capUsd.toFixed(2)} cap`,
          plain: `ALLOWED · $${usd.toFixed(4)} is under the $${r.capUsd.toFixed(2)} per-payment limit`,
        };
      },
      async () => {
        const r = await postJson<SimulateSpendResult>("/api/demo/simulate-spend", { amountXlm: 20 });
        if (r.allowed || r.errorCode !== "ContractError #13") {
          throw new Error(`Expected PerTxCapExceeded (#13), got ${r.allowed ? "allowed" : r.errorCode}`);
        }
        return {
          technical: `BLOCKED · ${r.errorName} (${shortCode(r.errorCode)})`,
          plain: `Blocked on-chain: over per-payment limit (${shortCode(r.errorCode)})`,
        };
      },
      async () => {
        const r = await postJson<RedteamResult>("/api/demo/redteam", { attack: "unlisted_recipient" });
        if (!r.rejected || r.errorCode !== "ContractError #10") {
          throw new Error(`Expected RecipientNotAllowlisted (#10), got ${r.errorCode}`);
        }
        return {
          technical: `BLOCKED · ${r.errorName ?? "TreasuryError::RecipientNotAllowlisted"} (${shortCode(r.errorCode)})`,
          plain: `Blocked on-chain: recipient not on the allowlist (${shortCode(r.errorCode)})`,
        };
      },
      async () => {
        const s = state as ParsecState | null;
        const proof = s?.proofs?.pqWithdrawRecoveryCli ?? s?.proofs?.pqWithdraw;
        if (!proof?.withdrawParams || !proof.payloadHashHex) {
          throw new Error("No recorded pq_withdraw proof with payload parameters");
        }
        const localHex = bytesToHex(buildPqWithdrawPayloadHash(proof.withdrawParams));
        if (localHex !== proof.payloadHashHex) {
          throw new Error(`Browser ${shortHash(localHex, 8, 4)} != on-chain ${shortHash(proof.payloadHashHex, 8, 4)}`);
        }
        return {
          technical: `MATCH · ${shortHash(localHex, 8, 4)} == on-chain payload_hash (tx ${shortHash(proof.txHash, 8, 4)})`,
          plain: `MATCH · fingerprint ${shortHash(localHex, 8, 4)} equals the one accepted on-chain (tx ${shortHash(proof.txHash, 8, 4)})`,
        };
      },
    ];

    const t0 = performance.now();
    let passed = 0;
    for (let i = 0; i < checks.length; i++) {
      update(i, { status: "RUNNING", detail: same("Running against Stellar Testnet...") });
      const start = performance.now();
      try {
        const detail = await checks[i]!();
        passed += 1;
        update(i, { status: "PASS", detail, ms: Math.round(performance.now() - start) });
      } catch (err) {
        update(i, {
          status: "FAIL",
          detail: same(err instanceof Error ? err.message : "Check failed"),
          ms: Math.round(performance.now() - start),
        });
      }
    }
    setSummary({ passed, totalMs: Math.round(performance.now() - t0) });
    setRunning(false);
  };

  const started = running || summary !== null;
  const allPassed = summary !== null && summary.passed === CHECK_COUNT;

  return (
    <section className="space-y-3 rounded-xl border border-slate-800 bg-[#0D111A] px-4 py-3" data-testid="live-self-test">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-semibold text-[#F4F1EA]">5-second live self-test</div>
          <div className="text-xs text-slate-400">
            {plain
              ? "Live prices, 3 spending-rule verdicts from the real contracts and the offline withdraw file. Simulation only: 0 XLM spent, wallets stay active."
              : "Price guard, 3 on-chain policy verdicts and recovery hash parity. Simulation only: 0 XLM spent, fleet stays NORMAL."}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-3">
          {summary && (
            <span
              className={`mono-tabular whitespace-nowrap text-xs font-semibold ${
                allPassed ? "text-[#10B981]" : "text-[#EF4444]"
              }`}
            >
              {summary.passed}/{CHECK_COUNT} live checks passed in {(summary.totalMs / 1000).toFixed(1)}s · 0 XLM spent
            </span>
          )}
          <button
            type="button"
            disabled={running}
            onClick={() => void run()}
            data-testid="run-self-test"
            className="whitespace-nowrap rounded-lg border border-slate-600 px-4 py-2 text-xs font-semibold text-slate-100 hover:border-[#F59E0B] disabled:opacity-50"
          >
            {running ? "Running live checks..." : "Run Live Protocol 30 Check"}
          </button>
        </div>
      </div>
      {started && (
        <ol className="divide-y divide-slate-800 rounded-lg border border-slate-800 bg-[#090C12]" data-testid="self-test-rows">
          {rows.map((row, i) => (
            <li
              key={CHECK_LABELS.technical[i]}
              className="grid grid-cols-[1.25rem_minmax(0,1fr)_4.5rem] items-start gap-x-3 gap-y-1 px-3 py-1.5 text-xs md:grid-cols-[1.25rem_16rem_4.5rem_minmax(0,1fr)_3.5rem]"
            >
              <span className="mono-tabular pt-0.5 text-slate-400">{i + 1}</span>
              <span className="min-w-0 break-words pt-0.5 text-slate-200">{labels[i]}</span>
              <span
                className={`mono-tabular rounded px-1.5 py-0.5 text-center text-[10px] font-semibold ${
                  row.status === "PASS"
                    ? "bg-[#10B981]/15 text-[#10B981]"
                    : row.status === "FAIL"
                      ? "bg-[#EF4444]/15 text-[#EF4444]"
                      : row.status === "RUNNING"
                        ? "bg-[#F59E0B]/15 text-[#F59E0B]"
                        : "bg-slate-800 text-slate-300"
                }`}
              >
                {row.status}
              </span>
              <span
                data-testid={`self-test-detail-${i + 1}`}
                className={`mono-tabular col-span-3 min-w-0 whitespace-normal break-words pt-0.5 md:col-span-1 ${
                  row.status === "FAIL" ? "text-[#EF4444]" : "text-slate-300"
                }`}
              >
                {row.detail[mode]}
              </span>
              <span className="mono-tabular hidden pt-0.5 text-right text-slate-400 md:block">
                {row.ms !== null ? `${row.ms} ms` : "-"}
              </span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

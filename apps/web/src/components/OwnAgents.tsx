import { useEffect, useRef } from "react";
import { type ExposureBreakdown, exposureBreakdown } from "@parsec/sdk/browser";
import { type AgentRun, useAgentInfo } from "../agentApi.js";
import type { UiMode } from "../copy.js";
import { restoreKey } from "../keyFile.js";
import { type Owner, type OwnVault, createVault, useOwnVault } from "../ownVault.js";
import { JOB_NAME, OWN_LIMITS, openTeam, startTeam, useWorkers, workerOf } from "../team.js";
import { AgentChat, plainReason } from "./AgentChat.js";
import { LedgerGrid } from "./LedgerGrid.js";
import { KillSwitch, OwnVaultCard, RestoreKey } from "./OwnVaultCard.js";

const PRIMARY = "min-h-12 rounded-xl px-6 py-3 text-base font-semibold disabled:opacity-60";

/** Spendable 24-hour cap plus any owner-set leak reward across the owner's wallets. Null without a price. */
export function exposureDetails(owner: Owner, xlmUsd: number | null | undefined): ExposureBreakdown | null {
  if (xlmUsd === null || xlmUsd === undefined || owner.vaults.some((v) => !v.buckets)) return null;
  const wallets = owner.vaults.map((v) => ({
    dailyCapsUsd: v.ownAgentSecret ? [v.dailyUsd, v.dailyUsd] : [v.dailyUsd],
    agentBalanceUsd: (Number(v.buckets!.agent_hot) / 1e7) * xlmUsd + Number(v.usdcBuckets?.agent_hot ?? 0) / 1e7,
    rewardUsd: (v.rewardXlm ?? 0) * xlmUsd,
  }));
  return exposureBreakdown(wallets, owner.killSwitch.sharedCap?.capUsd ?? null);
}

/** What somebody who stole every agent key of this owner could spend in 24 hours. Null without a price. */
export function exposureUsd(owner: Owner, xlmUsd: number | null | undefined): number | null {
  return exposureDetails(owner, xlmUsd)?.spendableUsd ?? null;
}

/** One line about what an agent did last. */
function lastAct(run: AgentRun, v: OwnVault): string {
  const step = run.steps.at(-1);
  if (!step) return run.reply || "It made no payment.";
  const what = `${step.amountXlm} ${step.asset ?? "XLM"}`;
  switch (step.outcome.status) {
    case "paid":
      return step.price ? `Bought the price from ${step.price.seller} for ${what}: 1 XLM = $${Number(step.price.priceUsd).toFixed(4)}.` : `Paid ${what} to the supplier.`;
    case "blocked": {
      const { code, name } = step.outcome.contractError;
      return `Tried to pay ${what}. The wallet said no: ${plainReason(code, v, true, step.to, v.payees) ?? name} (#${code}).`;
    }
    case "failed":
      return `${what} was not sent: ${step.outcome.reason}`;
    case "allowed_not_sent":
      return step.outcome.reason;
  }
}

/** Second scene: the visitor owns the wallets, holds the key and stops the agents. */
export function OwnAgents({ mode }: { mode: UiMode }) {
  const plain = mode === "plain";
  const info = useAgentInfo();
  const { owner, vault, params, busy, step, error } = useOwnVault();
  const workers = useWorkers();
  const stopped = Boolean(owner?.killSwitch.frozen);
  const stoppedBefore = useRef(stopped);
  // An agent at rest shows nothing of a stop, so it tries to pay once more and the wallet answers.
  useEffect(() => {
    if (stopped && !stoppedBefore.current && info?.enabled) startTeam(info);
    stoppedBefore.current = stopped;
  }, [stopped, info]);
  if (info === null || params === null) {
    return <section className="min-h-[188px] min-w-0 rounded-2xl border border-slate-800 bg-[#0D111A] p-4 sm:p-6" aria-hidden />;
  }
  if (!info.enabled || !info.supplier || !params.enabled) return null;

  const team = owner?.vaults.filter((v) => v.job) ?? [];
  const working = team.some((v) => workerOf(workers, v.contractId).working);
  const lost = owner ? exposureDetails(owner, params.xlmUsd) : null;
  const payees = [info.supplier, ...(info.outsideSeller ? [info.outsideSeller.payTo] : [])];
  const order = owner?.lastOrder;

  return (
    <section className="min-w-0 space-y-5 rounded-2xl border border-slate-800 bg-[#0D111A] p-4 sm:p-6" data-testid="own-agents">
      <div className="max-w-3xl">
        <h2 className="text-xl font-semibold text-[#F4F1EA] sm:text-2xl">{owner ? "Your agents, your key" : "Now be the owner"}</h2>
        <p className="mt-1.5 text-sm leading-relaxed text-slate-300 sm:text-base">
          {plain
            ? "Your browser makes a quantum-safe key and opens three wallets with test money. A real AI model works in each: one buys from an API, one buys prices from another company, and one pays invoices, except that somebody sends it a fake one. Stop all three with your key, or give a friend the stop card."
            : "Each wallet is a parsec-treasury with an ML-DSA-65 guardian made in this browser and the page's model as its agent (key_signs: its own Ed25519 key signs for the vault): $0.05 per payment, $0.10 per 24 hours, 20 test XLM and 0.5 test USDC. All follow one parsec-kill-switch, which holds a parsec-stop-card and can cap the wallets together."}
        </p>
      </div>

      {team.length < 3 && (
        <div className="flex flex-wrap items-center gap-x-5 gap-y-3">
          <button type="button" disabled={busy !== null} onClick={() => void openTeam(info)} className={`${PRIMARY} bg-[#F59E0B] text-[#090C12] hover:bg-[#FBBF24]`} data-testid="open-team">
            {busy === "create" ? (step ?? "Opening...") : team.length > 0 ? `Open the other ${3 - team.length}` : "Open three wallets"}
          </button>
          {!owner && (
            <>
              <button type="button" disabled={busy !== null} onClick={() => void createVault({ ...OWN_LIMITS, payees })} className="text-sm text-slate-300 underline disabled:opacity-60" data-testid="own-vault-create">
                Just one, without a job
              </button>
              <RestoreKey onText={(text) => void restoreKey(text)}>{busy === "restore" ? "Looking for your wallets..." : "I have a key file from before"}</RestoreKey>
            </>
          )}
        </div>
      )}
      {error && !vault && <p className="text-sm text-[#EF4444]">{error}</p>}

      {owner && vault && (
        <>
          {lost !== null && (
            <div className="space-y-1 text-sm text-slate-300 sm:text-base" data-testid="own-most-lost">
              <p>
                If every agent key were stolen now, the thief could spend{" "}
                <strong className="mono-tabular text-lg text-[#F4F1EA] sm:text-xl">${lost.spendableUsd.toFixed(2)}</strong> in 24 hours, only at addresses you approved.
              </p>
              {lost.rewardUsd > 0 && (
                <p className="text-sm text-slate-400" data-testid="own-most-lost-reward">
                  Handing a key in earns <strong className="mono-tabular text-slate-200">${lost.rewardUsd.toFixed(2)}</strong> more, from the savings you set aside for that.
                </p>
              )}
            </div>
          )}
          {team.length > 0 && (
            <div className="space-y-4">
              <LedgerGrid
                rows={team.map((v) => {
                  const w = workerOf(workers, v.contractId);
                  return { name: JOB_NAME[v.job!], marks: w.marks, result: w.refused ? `Refused #${w.refused}` : w.working && w.marks.length === 0 ? "working" : `${w.paid} paid`, refused: w.refused !== null };
                })}
                orders={order ? [order] : []}
                label="Payments of your agents, by ledger"
              />
              <KillSwitch owner={owner} plain={plain} />
              {!working && !stopped && (
                <button type="button" onClick={() => startTeam(info)} className="text-sm font-medium text-[#F59E0B] underline" data-testid="start-team">
                  Send them back to work
                </button>
              )}
              <ul className="grid gap-3 md:grid-cols-3">
                {team.map((v) => {
                  const w = workerOf(workers, v.contractId);
                  return (
                    <li key={v.contractId} className="min-w-0 rounded-xl border border-slate-800 bg-[#111622] p-3 text-sm" data-testid={`job-${v.job}`}>
                      <p className="flex items-center justify-between gap-2 font-semibold text-slate-100">
                        {JOB_NAME[v.job!]}
                        <span className="text-xs font-normal text-slate-400">{w.working ? "thinking..." : w.last ? "resting" : ""}</span>
                      </p>
                      <p className="mt-1 break-words text-slate-300">{w.error ?? (w.last ? lastAct(w.last, v) : w.working ? "Reading its first task." : "At rest.")}</p>
                    </li>
                  );
                })}
              </ul>
            </div>
          )}
          {team.length === 0 && <KillSwitch owner={owner} plain={plain} />}
          <details className="rounded-xl border border-slate-800 p-3 sm:p-4" open={team.length === 0} data-testid="wallet-details">
            <summary className="cursor-pointer text-sm font-semibold text-slate-200">Talk to one agent, change limits, connect your own agent, take money out</summary>
            <div className="mt-4 grid gap-5 lg:grid-cols-2">
              <AgentChat key={vault.contractId} mode={mode} info={info} vault={vault} opening="Pay our supplier 1 XLM for the invoice." />
              <OwnVaultCard owner={owner} vault={vault} mode={mode} supplier={info.supplier} seller={info.outsideSeller ?? null} withSwitch={false} />
            </div>
          </details>
        </>
      )}
    </section>
  );
}

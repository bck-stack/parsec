import { useState } from "react";
import { COPY, type UiMode } from "../copy.js";
import type { ParsecState, RedteamResult } from "../types.js";
import { AgentQuickConnect } from "./AgentQuickConnect.js";
import { FleetCalculator } from "./FleetCalculator.js";
import { PolicyBuilder } from "./PolicyBuilder.js";
import { PolicySimulator } from "./PolicySimulator.js";
import { WebhookInspector } from "./WebhookInspector.js";
import { X402Arena } from "./X402Arena.js";
import { ErrorNote, Panel } from "./ui.js";

/** [attack id, label, expected verdict (technical), expected verdict (plain)] */
const ATTACKS: Array<[string, string, string, string]> = [
  [
    "over_usd_cap",
    "Rogue Agent: 10,000 XLM spend",
    "Expected TreasuryError::PerTxCapExceeded (#13)",
    "Blocked on-chain: over per-payment limit (#13)",
  ],
  [
    "unlisted_recipient",
    "Prompt Injection: unlisted recipient",
    "Expected TreasuryError::RecipientNotAllowlisted (#10)",
    "Blocked on-chain: recipient not on the allowlist (#10)",
  ],
  [
    "stale_oracle",
    "Oracle Attack: stale / missing feed",
    "Expected GuardError::InsufficientQuorum (#4)",
    "Blocked on-chain: price feed stale or missing (#4)",
  ],
  [
    "locked_vault_agent",
    "Post-Lockdown: agent spend",
    "Expected LockdownError::FleetEmergencyLockdown (#100)",
    "Blocked on-chain: wallets are frozen (#100)",
  ],
];

export function FirewallTab({ state, mode }: { state: ParsecState | null; mode: UiMode }) {
  const copy = COPY[mode];
  const [redteamBusy, setRedteamBusy] = useState<string | null>(null);
  const [redteamResult, setRedteamResult] = useState<RedteamResult | null>(null);
  const [redteamError, setRedteamError] = useState<string | null>(null);
  const [policyBuilderOpen, setPolicyBuilderOpen] = useState(false);
  const [webhookInspectorOpen, setWebhookInspectorOpen] = useState(false);

  const triggerRedteam = async (attack: string) => {
    setRedteamBusy(attack);
    setRedteamError(null);
    try {
      const res = await fetch("/api/demo/redteam", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ attack }),
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || "Red-team request failed");
      }
      setRedteamResult(body as RedteamResult);
    } catch (err) {
      setRedteamError(err instanceof Error ? err.message : "Red-team request failed");
    } finally {
      setRedteamBusy(null);
    }
  };

  return (
    <section className="grid gap-6 lg:grid-cols-2">
      <div className="min-w-0 lg:col-span-2">
        <Panel
          title={copy.panels.x402}
          aside={
            <span className="whitespace-nowrap rounded bg-[#10B981]/15 px-2 py-0.5 text-[10px] font-semibold text-[#10B981]">
              LIVE x402 v2
            </span>
          }
        >
          <X402Arena state={state} mode={mode} />
        </Panel>
      </div>
      <div className="min-w-0 lg:col-span-2">
        <Panel
          title={copy.panels.calculator}
          aside={
            <span className="whitespace-nowrap rounded bg-[#F59E0B]/15 px-2 py-0.5 text-[10px] font-semibold text-[#F59E0B]">
              LIVE REFLECTOR PRICE
            </span>
          }
        >
          <FleetCalculator mode={mode} xlmPriceUsd={state?.priceGuard?.priceUsd ?? null} />
        </Panel>
      </div>
      <div className="min-w-0 space-y-6">
        <Panel
          title={copy.panels.simulator}
          aside={
            <span className="whitespace-nowrap rounded bg-[#10B981]/15 px-2 py-0.5 text-[10px] font-semibold text-[#10B981]">
              SOROBAN SIMULATION
            </span>
          }
        >
          <PolicySimulator xlmPriceUsd={state?.priceGuard?.priceUsd ?? null} />
        </Panel>
        <Panel title={copy.panels.redteam}>
          <div className="grid gap-2.5 sm:grid-cols-2">
            {ATTACKS.map(([attack, label, expectedTechnical, expectedPlain]) => (
              <button
                key={attack}
                type="button"
                disabled={redteamBusy !== null}
                onClick={() => void triggerRedteam(attack)}
                className="rounded-lg border border-slate-700 bg-[#090C12] px-3.5 py-3 text-left text-xs hover:border-[#EF4444]/60 disabled:opacity-50"
              >
                <div className="font-medium text-slate-200">
                  {redteamBusy === attack ? "Simulating..." : label}
                </div>
                <div className="mono-tabular mt-1 text-[10px] text-slate-400">
                  {mode === "plain" ? expectedPlain : expectedTechnical}
                </div>
              </button>
            ))}
          </div>
          <p className="text-xs text-slate-400">
            The agent is registered on Vault Alpha with a guardian-signed policy: $1.00 per tx, $5.00 per
            day, allowlist = sponsor only.
          </p>
          <ErrorNote message={redteamError} />
        </Panel>
      </div>

      <div className="min-w-0 space-y-6">
        <Panel title={copy.panels.verdict}>
          {redteamResult ? (
            <div className="space-y-3 text-xs">
              <div
                className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                  redteamResult.rejected
                    ? "border-[#EF4444]/40 bg-[#EF4444]/10"
                    : "border-[#F59E0B]/40 bg-[#F59E0B]/10"
                }`}
              >
                <span className={`font-semibold ${redteamResult.rejected ? "text-[#EF4444]" : "text-[#F59E0B]"}`}>
                  {redteamResult.rejected ? "BLOCKED ON-CHAIN" : "PRECONDITION NOT MET"}
                </span>
                <span className="mono-tabular text-[#F4F1EA]">
                  {redteamResult.errorName && redteamResult.errorName !== "NONE"
                    ? `${redteamResult.errorName} (${redteamResult.errorCode.replace("ContractError ", "")})`
                    : redteamResult.errorCode}
                </span>
              </div>
              <p className="text-slate-300">{redteamResult.explanation}</p>
              <pre className="mono-tabular max-h-40 overflow-auto whitespace-pre-wrap rounded-lg bg-[#090C12] p-3 text-[11px] text-slate-400">
                {redteamResult.diagnostic}
              </pre>
            </div>
          ) : (
            <p className="text-xs text-slate-400">
              Each scenario simulates the real call against the deployed Testnet contracts and decodes the
              returned contract error into its Rust enum name.
            </p>
          )}
        </Panel>
        <Panel title={copy.panels.connect}>
          <AgentQuickConnect />
        </Panel>
        <Panel
          title={copy.panels.webhooks}
          aside={
            <button
              type="button"
              aria-expanded={webhookInspectorOpen}
              onClick={() => setWebhookInspectorOpen((v) => !v)}
              className="whitespace-nowrap rounded-md border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-2.5 py-1 text-[11px] font-medium text-[#F59E0B] hover:bg-[#F59E0B]/20"
            >
              {webhookInspectorOpen ? "Hide" : "Show"}
            </button>
          }
        >
          {webhookInspectorOpen ? (
            <WebhookInspector mode={mode} />
          ) : (
            <p className="text-xs text-slate-400">
              HMAC-SHA256 signed alerts for blocked spends and fleet kill-switch actions.
            </p>
          )}
        </Panel>
      </div>

      <div className="min-w-0 lg:col-span-2">
        <Panel
          title={copy.panels.builder}
          aside={
            <button
              type="button"
              aria-expanded={policyBuilderOpen}
              onClick={() => setPolicyBuilderOpen((v) => !v)}
              className="whitespace-nowrap rounded-md border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-2.5 py-1 text-[11px] font-medium text-[#F59E0B] hover:bg-[#F59E0B]/20"
            >
              {policyBuilderOpen ? "Hide Builder" : "Open Builder"}
            </button>
          }
        >
          {policyBuilderOpen ? (
            <PolicyBuilder
              sponsorPublicKey={state?.sponsorPublicKey ?? state?.proofs?.pqWithdraw?.withdrawParams?.recipient ?? null}
              defaultVaultId={state?.contracts.treasuryVaults[0] ?? null}
            />
          ) : (
            <p className="text-xs text-slate-400">
              Pick ML-DSA-44/65/87, USD caps, cooldown, bucket split and allowlist. The browser generates a
              guardian key, signs <code className="mono-tabular text-slate-200">pq_set_agent_policy</code>, and
              exports <code className="mono-tabular text-[#F59E0B]">parsec-policy.json</code> plus the CLI call.
            </p>
          )}
        </Panel>
      </div>
    </section>
  );
}

import { useState } from "react";
import type { UiMode } from "../copy.js";
import type { P30AuthVerification, ParsecState, ProofTx } from "../types.js";
import { copyText, formatInt, shortHash } from "../format.js";

const P30_PROOF_TX = "348a4b05a508e46d8e88546ec298bc6b51cf42f6a558072da9dda56177a965ec";
const P30_ENFORCING_CPU = 4_816_293;

/** One live re-verification check: `pass` (emerald), `skip` (neutral, by design) or `fail` (red). */
export type CheckStatus = "pass" | "skip" | "fail";

const CHECK_BADGE: Record<CheckStatus, { text: string; className: string }> = {
  pass: { text: "PASS", className: "bg-[#10B981]/15 text-[#10B981]" },
  skip: { text: "SKIPPED", className: "bg-slate-500/20 text-slate-300" },
  fail: { text: "FAIL", className: "bg-[#EF4444]/15 text-[#EF4444]" },
};

function CheckRow({ status, label, value, title }: { status: CheckStatus; label: string; value: string; title?: string }) {
  const badge = CHECK_BADGE[status];
  return (
    <li className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5" data-check-status={status}>
      <span className="flex items-center gap-2 text-slate-300">
        <span className={`mono-tabular rounded px-1.5 py-0.5 text-[10px] font-semibold ${badge.className}`}>{badge.text}</span>
        {label}
      </span>
      <span className="mono-tabular min-w-0 break-all text-right text-slate-400" title={title}>
        {value}
      </span>
    </li>
  );
}

const pf = (ok: boolean): CheckStatus => (ok ? "pass" : "fail");

/** The known host error and a working recording mode (upstream fix deployed) are both expected results. */
const recordingAsDocumented = (r: P30AuthVerification) => r.recordingModeBugConfirmed || r.recordingModeError === null;

/** Status of the fresh enforcing-mode simulation: skipped (not failed) when the guardian is offline. */
function enforcingStatus(result: P30AuthVerification): CheckStatus {
  if (result.liveEnforcingSimulation === "SUCCESS") return "pass";
  return result.liveEnforcingSimulation === "SKIPPED" ? "skip" : "fail";
}

/** Plain-mode labels for the live re-verify rows; Technical mode keeps the raw host and RPC values. */
function verifyRows(result: P30AuthVerification, plain: boolean) {
  const enforcing = enforcingStatus(result);
  const skippedValue = plain
    ? "Skipped: the vault's guardian key stays offline by design"
    : "SKIPPED: vault custody guardian is offline by design (PARSEC_VAULT_GUARDIAN_SEED_HEX unset); the recorded enforcing tx above is verified live via RPC";
  if (!plain) {
    return [
      {
        status: pf(result.txStatus === "SUCCESS"),
        label: "Recorded tx status",
        value: `${result.txStatus} at ledger ${result.ledger ?? "-"} (${result.txVerifiedVia})`,
      },
      {
        status: pf(result.guardianCommitmentMatches),
        label: "Vault Alpha guardian commitment",
        value: `ML-DSA-${result.guardianParamSet ?? "?"} ${shortHash(result.guardianPkHashHex, 8, 6)}`,
      },
      {
        status: enforcing,
        label: "Fresh enforcing-mode ML-DSA-65 simulation",
        value:
          enforcing === "pass"
            ? `${formatInt(result.liveEnforcingCpuInstructions)} CPU (recorded ${formatInt(result.enforcingCpuInstructions)})`
            : enforcing === "skip"
              ? skippedValue
              : (result.liveEnforcingError ?? "FAILED"),
      },
      {
        status: pf(recordingAsDocumented(result)),
        label: "Recording mode on this RPC",
        value: result.recordingModeBugConfirmed
          ? `${result.recordingModeError}; fixed upstream in rs-soroban-env #1783, not on this RPC yet`
          : (result.recordingModeError ?? "succeeds: the RPC runs the upstream fix (rs-soroban-env #1783)"),
      },
    ];
  }
  return [
    {
      status: pf(result.txStatus === "SUCCESS"),
      label: "Proof transaction on Testnet",
      value: `${result.txStatus === "SUCCESS" ? "Succeeded" : result.txStatus} at ledger ${result.ledger ?? "-"}`,
    },
    {
      status: pf(result.guardianCommitmentMatches),
      label: "Vault Alpha guardian key matches",
      value: `Post-quantum key ${shortHash(result.guardianPkHashHex, 8, 6)}`,
    },
    {
      status: enforcing,
      label: "Fresh strict-mode preview of the approval",
      value:
        enforcing === "pass"
          ? `Works, ${formatInt(result.liveEnforcingCpuInstructions)} units of compute`
          : enforcing === "skip"
            ? skippedValue
            : "Failed",
      title: enforcing === "fail" ? (result.liveEnforcingError ?? undefined) : undefined,
    },
    {
      status: pf(recordingAsDocumented(result)),
      label: "Quick preview on this network node",
      value: result.recordingModeBugConfirmed
        ? "Still crashes: the fix exists, this node does not run it yet"
        : result.recordingModeError === null
          ? "Works: this node runs the fix"
          : "Failed for another reason",
      title: result.recordingModeError ?? undefined,
    },
  ];
}
/** Protocol 30 preview finding (recording vs enforcing `__check_auth`) with a live re-verify button. */
export function P30AuthProofCard({ proof, mode = "technical" }: { proof: ProofTx | undefined; mode?: UiMode }) {
  const plain = mode === "plain";
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<P30AuthVerification | null>(null);
  const [error, setError] = useState<string | null>(null);
  const txHash = proof?.txHash ?? P30_PROOF_TX;
  const explorerUrl = proof?.explorerUrl ?? `https://stellar.expert/explorer/testnet/tx/${txHash}`;
  const cpu = proof?.cpuInstructions ?? P30_ENFORCING_CPU;

  const verify = async () => {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/demo/verify-p30-auth", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      const body = await res.json();
      if (!res.ok) {
        throw new Error(body.error || `Verification returned HTTP ${res.status}`);
      }
      setResult(body as P30AuthVerification);
    } catch (err) {
      setResult(null);
      setError(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid="p30-proof-card" className="mt-4 space-y-3 rounded-lg border border-[#F59E0B]/50 bg-[#F59E0B]/[0.06] p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="text-xs font-semibold text-[#F59E0B]" data-testid="p30-proof-title">
            {plain
              ? "A network preview bug, and how Parsec works around it"
              : "Protocol 30 recording mode: CAP-85 ExternalRef + CustomAccount"}
          </div>
          {plain ? (
            <p className="max-w-4xl text-xs text-slate-300" data-testid="p30-proof-body">
              When the Stellar test network previews a payment that Vault Alpha itself must approve, its quick preview
              mode crashes with an internal network error. Stellar's developers have fixed it, and the public node does
              not run that version yet. Parsec does not need to wait: it builds the approval by hand, signs
              it with the vault's post-quantum guardian key, and previews it in strict mode. The vault's own approval
              check then runs on-chain and costs <span className="mono-tabular text-slate-100">{formatInt(cpu)}</span>{" "}
              units of compute.
            </p>
          ) : (
            <p className="max-w-4xl text-xs text-slate-300" data-testid="p30-proof-body">
              Recording-mode simulation of a call that Vault Alpha (a CAP-85 ExternalRef custom account) must authorize
              fails inside the host with{" "}
              <code className="mono-tabular text-[#EF4444]">HostError: Error(Context, InternalError)</code> (
              <code className="mono-tabular text-[#EF4444]">host.0.storage.try_borrow_mut failed</code>). The fix is merged
              upstream (
              <a
                href="https://github.com/stellar/rs-soroban-env/pull/1783"
                target="_blank"
                rel="noreferrer"
                className="underline decoration-slate-500"
              >
                rs-soroban-env #1783
              </a>
              ) but not on the public Testnet RPC yet. Workaround: build the <code className="mono-tabular text-slate-200">SorobanAuthorizationEntry</code> explicitly, sign its
              preimage with ML-DSA-65, and simulate in enforcing mode. <code className="mono-tabular">ParsecTreasury::__check_auth</code>{" "}
              then runs on-chain for <span className="mono-tabular text-slate-100">{formatInt(cpu)}</span> CPU instructions.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-x-3 text-xs">
            <span className="text-slate-400">
              {plain ? "Proof: Vault Alpha approved an XLM allowance" : "XLM SAC.approve authorized by Vault Alpha"}
            </span>
            <a
              href={explorerUrl}
              target="_blank"
              rel="noreferrer"
              className="mono-tabular text-[#F59E0B] underline decoration-[#F59E0B]/40"
            >
              {shortHash(txHash, 8, 8)}
            </a>
          </div>
        </div>
        <button
          type="button"
          disabled={busy}
          onClick={() => void verify()}
          className="whitespace-nowrap rounded-lg bg-[#F59E0B] px-4 py-2 text-xs font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-50"
        >
          {busy ? "Verifying on Testnet..." : "Verify Live Proof on Testnet"}
        </button>
      </div>
      {error && (
        <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">{error}</div>
      )}
      {result && (
        <div data-testid="p30-verify-result" className="space-y-2 rounded-lg bg-[#090C12] p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span className={`font-semibold ${result.liveRpcVerified ? "text-[#10B981]" : "text-[#EF4444]"}`}>
              {result.liveRpcVerified ? "VERIFIED LIVE ON TESTNET" : "NOT VERIFIED"}
            </span>
            <span className="mono-tabular text-slate-400">
              {result.elapsedMs} ms · ledger {result.latestLedger ?? "-"} · {result.xlmSpent} XLM spent · not submitted
            </span>
          </div>
          <ul className="space-y-1.5">
            {verifyRows(result, plain).map((row) => (
              <CheckRow key={row.label} status={row.status} label={row.label} value={row.value} title={row.title} />
            ))}
          </ul>
          {result.liveEnforcingSimulation === "SKIPPED" && (
            <p data-testid="p30-skip-note" className="text-slate-400">
              {plain
                ? "The vault's post-quantum guardian key never lives on this server, so a fresh signature cannot be made here. The recorded Testnet transaction is still checked live."
                : "SKIPPED is not a failure: the vault custody guardian stays offline by design, so the hosted API cannot sign a fresh enforcing-mode simulation. The recorded Testnet tx is verified live via RPC, the on-chain guardian commitment matches, and recording mode behaves as documented. Run scripts/prove-custom-account-auth.mjs locally with the guardian seed for a fresh enforcing proof."}
            </p>
          )}
        </div>
      )}
    </div>
  );
}

const PROOF_ORDER: Array<[string, string]> = [
  ["depositMuxed", "deposit_muxed"],
  ["setAgentPolicy", "pq_set_agent_policy"],
  ["agentSpend", "agent_spend"],
  ["delegatedAgentSpend", "agent_spend (CAP-71 delegate_auth)"],
  ["delegatedSacTransfer", "SAC.transfer (CAP-71 delegated)"],
  ["x402AgentPayment", "x402 exact SAC.transfer (Proof #14)"],
  ["outsideSellers", "x402 exact SAC.transfer (outside sellers)"],
  ["fleetAgentsFreeze", "activate_fleet_lockdown (8 paying wallets)"],
  ["killSwitch", "pq_freeze_all (Parsec + OpenZeppelin)"],
  ["openChannel", "open_channel"],
  ["settleVoucher", "settle_voucher"],
  ["reconcile", "reconcile"],
  ["pqWithdraw", "pq_withdraw"],
  ["pqWithdrawRecoveryCli", "pq_withdraw (recovery CLI)"],
  ["customAccountCheckAuth", "__check_auth (CAP-87)"],
  ["activateFleetLockdown", "activate_fleet_lockdown"],
  ["restoreFleetNormal", "restore_fleet_normal"],
];

interface ProofLedgerProps {
  state: ParsecState | null;
  mode?: UiMode;
  defaultOpen?: boolean;
}

export function ProofLedger({ state, mode = "technical", defaultOpen = false }: ProofLedgerProps) {
  const [copied, setCopied] = useState<string | null>(null);
  const [open, setOpen] = useState(defaultOpen);
  const proofs = state?.proofs ?? {};
  const rows = PROOF_ORDER.filter(([key]) => proofs[key]).map(([key, fn]) => ({
    key,
    fn,
    proof: proofs[key]!,
  }));
  const proofHashes = new Set(rows.map((r) => r.proof.txHash));
  const session = (state?.recentTxs ?? []).filter((t) => !proofHashes.has(t.txHash)).slice(0, 8);

  const onCopy = async (hash: string) => {
    if (await copyText(hash)) {
      setCopied(hash);
      setTimeout(() => setCopied((c) => (c === hash ? null : c)), 1500);
    }
  };

  return (
    <section className="rounded-xl border border-slate-800 bg-[#0D111A]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center justify-between px-5 py-3.5 text-left"
        aria-expanded={open}
      >
        <span className="text-sm font-semibold tracking-wide text-[#F4F1EA]">
          Proof Ledger{" "}
          <span className="font-normal text-slate-400">
            · {rows.length > 0 ? `${rows.length} ` : ""}Stellar Testnet transactions you can check
            {state?.deployedAt ? ` · deployed ${new Date(state.deployedAt).toUTCString()}` : ""}
          </span>
        </span>
        <span className="text-xs text-slate-400">{open ? "Hide" : "Show"}</span>
      </button>
      {open && (
        <div className="border-t border-slate-800 px-5 pb-4">
          <P30AuthProofCard proof={proofs.customAccountCheckAuth} mode={mode} />
          {rows.length === 0 ? (
            <p className="py-3 text-xs text-slate-400">
              No proofs recorded. Run <code className="mono-tabular">pnpm deploy:testnet</code>.
            </p>
          ) : (
            <ul className="divide-y divide-slate-800/70">
              {rows.map(({ key, fn, proof }) => (
                <li key={key} className="flex flex-wrap items-center gap-x-4 gap-y-1 py-2.5 text-xs">
                  <code className="mono-tabular w-full shrink-0 text-[#F59E0B] sm:w-56">{fn}</code>
                  <span className="min-w-0 flex-1 text-slate-300">
                    {proof.label}
                    {proof.cpuInstructions ? (
                      <span className="mono-tabular ml-2 inline-flex whitespace-nowrap rounded bg-slate-800/80 px-1.5 py-0.5 text-[10px] text-slate-300">
                        {formatInt(proof.cpuInstructions)} CPU insns
                      </span>
                    ) : null}
                  </span>
                  <a
                    href={proof.explorerUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="mono-tabular text-slate-200 underline decoration-slate-600 hover:text-[#F59E0B]"
                  >
                    {shortHash(proof.txHash, 10, 8)}
                  </a>
                  <button
                    type="button"
                    onClick={() => void onCopy(proof.txHash)}
                    className="rounded border border-slate-700 px-2 py-0.5 text-[11px] text-slate-400 hover:border-slate-500 hover:text-slate-200"
                  >
                    {copied === proof.txHash ? "Copied" : "Copy"}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {session.length > 0 && (
            <div className="mt-3 border-t border-slate-800 pt-3">
              <div className="mb-1.5 text-[11px] uppercase tracking-wider text-slate-400">
                This session
              </div>
              <ul className="space-y-1.5">
                {session.map((t) => (
                  <li key={t.txHash} className="flex flex-wrap items-center gap-x-4 text-xs">
                    <span className="min-w-0 flex-1 text-slate-300">{t.label}</span>
                    <a
                      href={t.explorerUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="mono-tabular text-slate-200 underline decoration-slate-600 hover:text-[#F59E0B]"
                    >
                      {shortHash(t.txHash, 10, 8)}
                    </a>
                    <button
                      type="button"
                      onClick={() => void onCopy(t.txHash)}
                      className="rounded border border-slate-700 px-2 py-0.5 text-[11px] text-slate-400 hover:border-slate-500 hover:text-slate-200"
                    >
                      {copied === t.txHash ? "Copied" : "Copy"}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
    </section>
  );
}

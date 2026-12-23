import { useEffect, useState } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import {
  buildCustomVaultGovernanceMessages,
  bytesToHex,
  computeDeployedContractId,
  loadPqSigning,
} from "@parsec/sdk/browser";
import type { UiMode } from "../copy.js";
import type { ParsecState } from "../types.js";
import { contractUrl, formatXlm, shortHash } from "../format.js";

interface DeployParams {
  deployer: string | null;
  networkPassphrase: string;
  priceGuardId: string;
  xlmSacId: string;
  limits: { maxPerTxUsd: number; maxDailyUsd: number; maxAllowlist: number; perIpPerHour: number; globalPerDay: number };
  enabled: boolean;
}

interface DeployResult {
  contractId: string;
  explorerUrl: string;
  guardianPkHashHex: string;
  txs: Array<{ label: string; txHash: string; explorerUrl: string }>;
}

interface Inspection {
  guardianPkHashHex: string | null;
  pqNonce: string | null;
  tokenSymbolXlm: string | null;
  policy: { perTxUsd: number; dailyUsd: number; allowlist: string[]; expiresAt: string; revoked: boolean } | null;
  buckets: { cold_pq: string; tax_reserve: string; agent_hot: string; total_tracked: string } | null;
  overCapSimulation: { amountXlm: number; allowed: boolean; errorCode: string; errorName: string } | null;
}

interface DeployOwnVaultProps {
  state: ParsecState | null;
  mode: UiMode;
}

/**
 * Self-service vault: this browser generates a fresh ML-DSA-65 guardian key and an agent key,
 * the visitor picks per-tx and daily USD caps, and the browser signs `pq_set_agent_policy` and
 * `pq_register_token` for the deterministic contract ID of a random salt. The API verifies both
 * signatures, deploys a normal-Wasm parsec-treasury instance and submits them. The guardian
 * secret key never leaves this tab unless the visitor downloads it.
 */
export function DeployOwnVault({ state, mode }: DeployOwnVaultProps) {
  const plain = mode === "plain";
  const [params, setParams] = useState<DeployParams | null>(null);
  const [perTxUsd, setPerTxUsd] = useState("1");
  const [dailyUsd, setDailyUsd] = useState("5");
  const [recipient, setRecipient] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<DeployResult | null>(null);
  const [inspection, setInspection] = useState<Inspection | null>(null);
  const [agent, setAgent] = useState<string | null>(null);
  const [guardianExport, setGuardianExport] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    fetch("/api/vaults/deploy-custom")
      .then((r) => (r.ok ? r.json() : null))
      .then((p: DeployParams | null) => {
        if (alive) setParams(p);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    setRecipient((r) => r || state?.merchantPublicKey || "");
  }, [state?.merchantPublicKey]);

  const deploy = async () => {
    if (!params?.deployer) return;
    setBusy("deploy");
    setError(null);
    setResult(null);
    setInspection(null);
    try {
      const perTx = Number(perTxUsd);
      const daily = Number(dailyUsd);
      if (!(perTx > 0 && perTx <= params.limits.maxPerTxUsd)) throw new Error(`Per-payment cap must be between $0 and $${params.limits.maxPerTxUsd}`);
      if (!(daily >= perTx && daily <= params.limits.maxDailyUsd)) throw new Error(`Daily cap must be between the per-payment cap and $${params.limits.maxDailyUsd}`);
      const allow = recipient.trim();
      if (!/^[GC][A-Z2-7]{55}$/.test(allow)) throw new Error("Recipient must be a G... or C... Stellar address");

      const { generatePqKeypair, signPqAction } = await loadPqSigning();
      const guardian = generatePqKeypair("ml-dsa-65");
      const agentKp = Keypair.random();
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const contractId = computeDeployedContractId({ deployer: params.deployer, salt, networkPassphrase: params.networkPassphrase });
      const expiresAt = BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400);
      const policy = {
        agent: agentKp.publicKey(),
        dailyUsdCapE7: BigInt(Math.round(daily * 1e7)),
        perTxUsdCapE7: BigInt(Math.round(perTx * 1e7)),
        minIntervalSecs: 0n,
        allowlist: [allow],
        expiresAt,
        revoked: false,
      };
      const msgs = buildCustomVaultGovernanceMessages({
        networkPassphrase: params.networkPassphrase,
        contractId,
        policy,
        xlmSacId: params.xlmSacId,
      });
      const setAgentSig = signPqAction(guardian.secretKey, "ml-dsa-65", msgs.setAgentMessage).signature;
      const regSig = signPqAction(guardian.secretKey, "ml-dsa-65", msgs.registerTokenMessage).signature;
      const res = await fetch("/api/vaults/deploy-custom", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          saltHex: bytesToHex(salt),
          contractId,
          guardianPublicKeyHex: bytesToHex(guardian.publicKey),
          perTxUsd: perTx,
          dailyUsd: daily,
          agent: agentKp.publicKey(),
          allowlist: [allow],
          expiresAt: expiresAt.toString(),
          setAgentSigHex: bytesToHex(setAgentSig),
          registerTokenSigHex: bytesToHex(regSig),
        }),
      });
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `Deploy failed (HTTP ${res.status})`);
      setResult(body as DeployResult);
      setAgent(agentKp.publicKey());
      setGuardianExport(
        JSON.stringify(
          {
            vault: contractId,
            algorithm: "ml-dsa-65",
            guardianPkHashHex: guardian.pkHashHex,
            guardianSecretKeyHex: bytesToHex(guardian.secretKey),
            agentSecret: agentKp.secret(),
            nextPqNonce: 2,
          },
          null,
          2
        )
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : "Deploy failed");
    } finally {
      setBusy(null);
    }
  };

  const inspect = async () => {
    if (!result || !agent) return;
    setBusy("inspect");
    setError(null);
    try {
      const q = new URLSearchParams({ agent, recipient: recipient.trim() });
      const res = await fetch(`/api/vaults/custom/${result.contractId}?${q.toString()}`);
      const body = await res.json();
      if (!res.ok) throw new Error(body.error || `Inspect failed (HTTP ${res.status})`);
      setInspection(body as Inspection);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Inspect failed");
    } finally {
      setBusy(null);
    }
  };

  const download = () => {
    if (!guardianExport || !result) return;
    const url = URL.createObjectURL(new Blob([guardianExport], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = `parsec-vault-${result.contractId.slice(0, 8)}-guardian.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div className="space-y-3 text-xs" data-testid="deploy-own-vault">
      <p className="leading-relaxed text-slate-400">
        {plain
          ? "Create your own protected wallet on Stellar Testnet. Your browser makes a quantum-safe owner key that only you hold, you choose the dollar limits, and the contract enforces them."
          : "Your browser generates an ML-DSA-65 guardian and a CAP-71 agent key, derives the contract ID from a random salt, and signs pq_set_agent_policy (nonce 0) and pq_register_token XLM (nonce 1). The API verifies both FIPS 204 signatures before spending any fee, then deploys a normal-Wasm parsec-treasury instance wired to the live Reflector + RedStone price guard."}
      </p>
      <div className="grid gap-2 sm:grid-cols-3">
        <label className="block text-slate-400">
          Per-payment cap (USD)
          <input
            type="number"
            min="0.01"
            step="0.01"
            value={perTxUsd}
            onChange={(e) => setPerTxUsd(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-2 py-1.5 text-[#F4F1EA]"
          />
        </label>
        <label className="block text-slate-400">
          Daily cap (USD)
          <input
            type="number"
            min="0.01"
            step="0.01"
            value={dailyUsd}
            onChange={(e) => setDailyUsd(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-2 py-1.5 text-[#F4F1EA]"
          />
        </label>
        <label className="block text-slate-400">
          Allowed recipient
          <input
            type="text"
            value={recipient}
            onChange={(e) => setRecipient(e.target.value)}
            placeholder="G... or C..."
            className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-2 py-1.5 text-[#F4F1EA]"
          />
        </label>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy !== null || !params?.enabled}
          onClick={() => void deploy()}
          className="rounded-lg bg-[#F59E0B] px-3 py-1.5 font-semibold text-[#0B0E14] disabled:opacity-50"
        >
          {busy === "deploy" ? "Signing and deploying..." : plain ? "Create my wallet" : "Generate ML-DSA-65 key & deploy"}
        </button>
        {result && (
          <button
            type="button"
            disabled={busy !== null}
            onClick={() => void inspect()}
            className="rounded-lg border border-slate-700 px-3 py-1.5 font-semibold text-slate-200 disabled:opacity-50"
          >
            {busy === "inspect" ? "Reading..." : "Inspect live vault"}
          </button>
        )}
        {guardianExport && (
          <button type="button" onClick={download} className="rounded-lg border border-slate-700 px-3 py-1.5 text-slate-200">
            Download guardian key (stays local)
          </button>
        )}
        {params && (
          <span className="text-[11px] text-slate-400">
            limits: ${params.limits.maxPerTxUsd}/tx, ${params.limits.maxDailyUsd}/day, {params.limits.perIpPerHour} deploys/hour
          </span>
        )}
      </div>
      {params && !params.enabled && (
        <p className="text-slate-400">Self-service deploys are disabled on this API (no fee payer configured).</p>
      )}
      {error && <p className="text-[#EF4444]">{error}</p>}
      {result && (
        <div className="space-y-1 rounded-lg bg-[#090C12] p-3 text-slate-300">
          <div>
            Vault{" "}
            <a className="mono-tabular text-[#F59E0B] underline" href={contractUrl(result.contractId)} target="_blank" rel="noreferrer">
              {shortHash(result.contractId, 8, 6)}
            </a>{" "}
            · guardian pk_hash <span className="mono-tabular">{shortHash(result.guardianPkHashHex, 8, 6)}</span>
          </div>
          {result.txs.map((t) => (
            <div key={t.txHash}>
              {t.label}:{" "}
              <a className="mono-tabular underline" href={t.explorerUrl} target="_blank" rel="noreferrer">
                {shortHash(t.txHash, 8, 6)}
              </a>
            </div>
          ))}
        </div>
      )}
      {inspection && (
        <div className="space-y-1 rounded-lg border border-slate-800 p-3 text-slate-300">
          <div>
            On-chain guardian {shortHash(inspection.guardianPkHashHex, 8, 6)} · nonce {inspection.pqNonce} · XLM symbol{" "}
            {inspection.tokenSymbolXlm ?? "-"}
          </div>
          {inspection.policy && (
            <div>
              Policy: ${inspection.policy.perTxUsd}/tx, ${inspection.policy.dailyUsd}/day, allowlist{" "}
              {inspection.policy.allowlist.map((a) => shortHash(a, 4, 4)).join(", ")}
            </div>
          )}
          {inspection.buckets && (
            <div>
              Buckets: ColdPq {formatXlm(inspection.buckets.cold_pq)} · TaxReserve {formatXlm(inspection.buckets.tax_reserve)} ·
              AgentHot {formatXlm(inspection.buckets.agent_hot)} XLM
            </div>
          )}
          {inspection.overCapSimulation && (
            <div>
              Simulated 20 XLM agent spend:{" "}
              <span className={inspection.overCapSimulation.allowed ? "text-[#10B981]" : "text-[#EF4444]"}>
                {inspection.overCapSimulation.allowed ? "allowed" : `blocked ${inspection.overCapSimulation.errorCode} ${inspection.overCapSimulation.errorName}`}
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

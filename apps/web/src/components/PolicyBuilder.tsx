import { useEffect, useMemo, useState } from "react";
import {
  PQ_ALGORITHMS,
  SPLIT_PRESETS,
  type PolicyExport,
  type PqAlgorithm,
  type SplitPresetId,
  bytesToHex,
  loadPolicyExport,
  loadPqSigning,
  pqStorageFootprint,
} from "@parsec/sdk/browser";
import { shortHash } from "../format.js";
import { CopyBlock } from "./AgentQuickConnect.js";
import { plainDecimal } from "../format";

const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
const ONE_YEAR_SECS = 365n * 86_400n;

interface PolicyBuilderProps {
  sponsorPublicKey: string | null;
  defaultVaultId: string | null;
}

interface Generated {
  out: PolicyExport;
  seedHex: string;
  pkHashHex: string;
  alg: PqAlgorithm;
}

const inputClass =
  "mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none";

/**
 * Builds an `AgentPolicy` plus a fresh ML-DSA guardian key entirely in the browser and exports
 * `parsec-policy.json` and the matching `pq_set_agent_policy` CLI call. The seed is never sent anywhere.
 */
export function PolicyBuilder({ sponsorPublicKey, defaultVaultId }: PolicyBuilderProps) {
  const [alg, setAlg] = useState<PqAlgorithm>("ml-dsa-65");
  const [perTxUsd, setPerTxUsd] = useState("1.00");
  const [dailyUsd, setDailyUsd] = useState("25.00");
  const [cooldownSecs, setCooldownSecs] = useState("30");
  const [splitPreset, setSplitPreset] = useState<SplitPresetId>("conservative");
  const [recipient, setRecipient] = useState("");
  const [agent, setAgent] = useState("");
  const [vaultId, setVaultId] = useState("");
  const [nonce, setNonce] = useState("0");
  const [includeSeed, setIncludeSeed] = useState(false);
  const [generated, setGenerated] = useState<Generated | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (sponsorPublicKey) {
      setRecipient((prev) => prev || sponsorPublicKey);
      setAgent((prev) => prev || sponsorPublicKey);
    }
  }, [sponsorPublicKey]);

  useEffect(() => {
    if (defaultVaultId) setVaultId((prev) => prev || defaultVaultId);
  }, [defaultVaultId]);

  const generate = async () => {
    setError(null);
    try {
      // ML-DSA keygen and signing are fetched on first use so they stay out of the main bundle.
      const [{ generatePqKeypair }, { buildPolicyExport }] = await Promise.all([loadPqSigning(), loadPolicyExport()]);
      const seed = new Uint8Array(32);
      crypto.getRandomValues(seed);
      const kp = generatePqKeypair(alg, seed);
      const out = buildPolicyExport(
        {
          alg,
          perTxUsd: plainDecimal(perTxUsd),
          dailyUsd: plainDecimal(dailyUsd),
          cooldownSecs,
          splitPreset,
          agent,
          recipient,
          vaultId,
          nonce,
          expiresAt: BigInt(Math.floor(Date.now() / 1000)) + ONE_YEAR_SECS,
          networkPassphrase: TESTNET_PASSPHRASE,
        },
        kp
      );
      setGenerated({ out, seedHex: bytesToHex(seed), pkHashHex: kp.pkHashHex, alg });
    } catch (err) {
      setGenerated(null);
      setError(err instanceof Error ? err.message : "Policy build failed");
    }
  };

  const configText = useMemo(() => {
    if (!generated) return "";
    const config = structuredClone(generated.out.config) as Record<string, Record<string, unknown>>;
    if (includeSeed && config.guardian) {
      config.guardian.seedHex = generated.seedHex;
      config.guardian.secret =
        "INCLUDED: guardian.seedHex re-derives the secret key. Store this file offline and never commit it.";
    }
    return JSON.stringify(config, null, 2);
  }, [generated, includeSeed]);

  const download = () => {
    if (!configText) return;
    const url = URL.createObjectURL(new Blob([configText], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = url;
    a.download = "parsec-policy.json";
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const fp = pqStorageFootprint(alg);

  return (
    <div className="space-y-4">
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <label className="block text-xs text-slate-400">
          Guardian algorithm
          <select value={alg} onChange={(e) => setAlg(e.target.value as PqAlgorithm)} className={inputClass}>
            {PQ_ALGORITHMS.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-slate-400">
          Per-tx USD cap
          <input type="text" inputMode="decimal" value={perTxUsd} onChange={(e) => setPerTxUsd(e.target.value)} className={inputClass} />
        </label>
        <label className="block text-xs text-slate-400">
          Daily USD cap
          <input type="text" inputMode="decimal" value={dailyUsd} onChange={(e) => setDailyUsd(e.target.value)} className={inputClass} />
        </label>
        <label className="block text-xs text-slate-400">
          Velocity cooldown (seconds)
          <input type="text" inputMode="numeric" value={cooldownSecs} onChange={(e) => setCooldownSecs(e.target.value)} className={inputClass} />
        </label>
        <label className="block text-xs text-slate-400">
          Bucket split (cold/reserve/hot)
          <select value={splitPreset} onChange={(e) => setSplitPreset(e.target.value as SplitPresetId)} className={inputClass}>
            {Object.values(SPLIT_PRESETS).map((p) => (
              <option key={p.id} value={p.id}>
                {p.label}
              </option>
            ))}
          </select>
        </label>
        <label className="block text-xs text-slate-400 sm:col-span-1 lg:col-span-2">
          Allowlisted recipient (G... or C...)
          <input type="text" value={recipient} onChange={(e) => setRecipient(e.target.value)} className={inputClass} />
        </label>
        <label className="block text-xs text-slate-400">
          Guardian nonce
          <input type="text" inputMode="numeric" value={nonce} onChange={(e) => setNonce(e.target.value)} className={inputClass} />
        </label>
        <label className="block text-xs text-slate-400 lg:col-span-2">
          Agent address (AgentPolicy.agent)
          <input type="text" value={agent} onChange={(e) => setAgent(e.target.value)} className={inputClass} />
        </label>
        <label className="block text-xs text-slate-400 lg:col-span-2">
          Target vault (C..., guardian must match the new commitment)
          <input type="text" value={vaultId} onChange={(e) => setVaultId(e.target.value)} className={inputClass} />
        </label>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={() => void generate()}
          className="rounded-lg bg-[#F59E0B] px-4 py-2 text-xs font-semibold text-[#090C12] hover:bg-[#F59E0B]/90"
        >
          Generate Fresh Guardian Key & Export Config
        </button>
        <span className="mono-tabular text-[11px] text-slate-400">
          {alg}: {fp.pkBytes.toLocaleString("en-US")} B key {"->"} {fp.commitmentBytes} B on-chain commitment
        </span>
      </div>

      {error && (
        <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">{error}</div>
      )}

      {generated && (
        <div className="space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[#10B981]/40 bg-[#10B981]/10 px-3 py-2 text-xs">
            <span className="mono-tabular text-[#10B981]">
              {generated.alg} PqKeyCommitment pk_hash {shortHash(generated.pkHashHex, 12, 8)} · signed set_agent in{" "}
              {generated.out.signMs} ms · {generated.out.signatureBytes.toLocaleString("en-US")} B sig
            </span>
            <span className="text-slate-300">
              The seed was made with crypto.getRandomValues and stays in this tab.
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-4">
            <button
              type="button"
              onClick={download}
              className="rounded-lg border border-[#F59E0B]/60 bg-[#F59E0B]/15 px-4 py-2 text-xs font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/25"
            >
              Download parsec-policy.json
            </button>
            <label className="flex items-center gap-2 text-xs text-slate-400">
              <input
                type="checkbox"
                checked={includeSeed}
                onChange={(e) => setIncludeSeed(e.target.checked)}
                className="accent-[#EF4444]"
              />
              Include the 32-byte seed in the export (off by default, keep the file offline)
            </label>
          </div>
          <div className="grid gap-4 lg:grid-cols-2">
            <div className="min-w-0">
              <CopyBlock label="parsec-policy.json" text={configText} maxHeightClass="max-h-56" />
            </div>
            <div className="min-w-0">
              <CopyBlock
                label="stellar contract invoke: pq_set_agent_policy"
                text={generated.out.invokeCommand}
                maxHeightClass="max-h-56"
              />
            </div>
          </div>
          <p className="text-[11px] text-slate-400">
            The vault accepts this call only if its guardian commitment equals the pk_hash above and the nonce matches
            get_nonce. Deploy a vault with this commitment and split via deploy_fleet_vault first, or rotate to it with
            pq_rotate_guardian.
          </p>
        </div>
      )}
    </div>
  );
}

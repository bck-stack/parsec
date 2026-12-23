import { useState } from "react";
import { PQ_ALGORITHMS, type PqAlgorithm, loadPqSigning, pqStorageFootprint } from "@parsec/sdk/browser";
import { formatInt } from "../format.js";

const LABELS: Record<PqAlgorithm, string> = {
  "ml-dsa-44": "ML-DSA-44 (NIST L2)",
  "ml-dsa-65": "ML-DSA-65 (NIST L3 · Default)",
  "ml-dsa-87": "ML-DSA-87 (NIST L5)",
};

interface BenchResult {
  signMs: number;
  verified: boolean;
}

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  crypto.getRandomValues(out);
  return out;
}

const nextFrame = () => new Promise<void>((resolve) => window.setTimeout(resolve, 0));

/** Real in-browser ML-DSA keygen + sign for all three FIPS 204 sets, next to on-chain storage math. */
export function PqBenchmark() {
  const [results, setResults] = useState<Partial<Record<PqAlgorithm, BenchResult>>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async () => {
    setBusy(true);
    setError(null);
    setResults({});
    try {
      // ML-DSA is fetched on first use so it stays out of the main bundle.
      const { generatePqKeypair, signPqAction, verifyPqAction } = await loadPqSigning();
      const message = randomBytes(128);
      for (const alg of PQ_ALGORITHMS) {
        await nextFrame();
        const kp = generatePqKeypair(alg, randomBytes(32));
        const signed = signPqAction(kp.secretKey, alg, message);
        const verified = verifyPqAction(signed.signature, kp.publicKey, alg, message);
        setResults((prev) => ({ ...prev, [alg]: { signMs: signed.durationMs, verified } }));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Benchmark failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-400">
        Vaults store a 36-byte <code className="mono-tabular text-slate-200">PqKeyCommitment</code> (param_set +
        SHA-256 of the key) instead of the raw ML-DSA public key. The key travels only inside the signed call.
      </p>
      <div className="overflow-hidden rounded-lg border border-slate-800">
        <table className="w-full table-fixed text-left text-xs">
          <thead className="bg-[#090C12] text-[10px] uppercase tracking-wide text-slate-400">
            <tr>
              <th className="w-[36%] px-2.5 py-2 font-medium">Parameter set</th>
              <th className="w-[24%] px-2.5 py-2 font-medium">Key to chain</th>
              <th className="w-[14%] px-2.5 py-2 font-medium">Saved</th>
              <th className="w-[13%] px-2.5 py-2 font-medium">Signature</th>
              <th className="w-[13%] px-2.5 py-2 text-right font-medium">Sign</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-800">
            {PQ_ALGORITHMS.map((alg) => {
              const fp = pqStorageFootprint(alg);
              const r = results[alg];
              return (
                <tr key={alg} className={alg === "ml-dsa-65" ? "bg-[#F59E0B]/5" : undefined}>
                  <td className="truncate px-2.5 py-2 text-slate-200">{LABELS[alg]}</td>
                  <td className="mono-tabular truncate px-2.5 py-2 text-slate-300">
                    {formatInt(fp.pkBytes)} B {"->"} <span className="text-[#F59E0B]">{fp.commitmentBytes} B</span>
                  </td>
                  <td className="mono-tabular px-2.5 py-2 font-semibold text-[#10B981]">{fp.savedPct.toFixed(1)}%</td>
                  <td className="mono-tabular px-2.5 py-2 text-slate-300">{formatInt(fp.sigBytes)} B</td>
                  <td
                    className={`mono-tabular px-2.5 py-2 text-right ${
                      r ? (r.verified ? "text-[#10B981]" : "text-[#EF4444]") : "text-slate-400"
                    }`}
                    title={r ? (r.verified ? "Signature verified in this browser" : "Signature failed to verify") : undefined}
                  >
                    {r ? `${r.signMs.toFixed(1)} ms` : busy ? "..." : "-"}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          disabled={busy}
          onClick={() => void run()}
          className="rounded-lg border border-[#F59E0B]/60 bg-[#F59E0B]/15 px-4 py-2 text-xs font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/25 disabled:opacity-50"
        >
          {busy ? "Benchmarking..." : "Benchmark ML-DSA-44 / 65 / 87 in Browser"}
        </button>
        <span className="text-[11px] text-slate-400">
          Fresh random 32-byte seed per set, FIPS 204 sign with context parsec/v1, then verify.
        </span>
      </div>
      {error && (
        <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">{error}</div>
      )}
    </div>
  );
}

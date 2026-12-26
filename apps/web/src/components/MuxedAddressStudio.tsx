import { useMemo, useState } from "react";
import {
  type DecodedSubAccount,
  type QrMatrix,
  type WaterfallPreview,
  decodeSubAccountAddress,
  encodeQr,
  encodeSubAccountAddress,
  parseU64,
  previewWaterfall,
  qrToSvgPath,
} from "@parsec/sdk/browser";
import { copyText, formatInt, shortHash } from "../format.js";
import type { UiMode } from "../copy.js";
import type { ParsecState } from "../types.js";
import { plainDecimal } from "../format";

const PRESETS: Array<[string, string]> = [
  ["4021", "Agent Operations"],
  ["7001", "API Revenue"],
  ["9001", "Partner Escrow"],
];

const BUCKET_STYLE: Record<string, { label: string; color: string }> = {
  ColdPq: { label: "Cold (ColdPq)", color: "#38BDF8" },
  TaxReserve: { label: "Time-Locked Reserve", color: "#A78BFA" },
  AgentHot: { label: "AgentHot", color: "#F59E0B" },
};

const QR_BORDER = 4;

interface MuxedAddressStudioProps {
  state: ParsecState | null;
  mode?: UiMode;
}

type Derived =
  | { ok: true; wAddress: string; muxedId: string; qr: QrMatrix; waterfall: WaterfallPreview }
  | { ok: false; error: string };

function errorText(err: unknown, fallback: string): string {
  return err instanceof Error ? err.message : fallback;
}

/**
 * CAP-84 sub-account studio: derive a Vault Alpha `W...` deposit address for any u64 ID with an
 * inline SVG QR code and the 70/20/10 waterfall preview, or decode any pasted `W...` address.
 */
export function MuxedAddressStudio({ state, mode = "technical" }: MuxedAddressStudioProps) {
  const plain = mode === "plain";
  const [muxedIdText, setMuxedIdText] = useState("4021");
  const [amountText, setAmountText] = useState("10");
  const [decodeInput, setDecodeInput] = useState("");
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);

  const vaultAlphaId = state?.contracts.treasuryVaults[0] ?? "";
  const xlmPrice = state?.priceGuard?.priceUsd ?? null;
  const knownVaults = useMemo(
    () =>
      (state?.vaults.length
        ? state.vaults.map((v) => ({ name: v.name, contractId: v.contractId }))
        : (state?.contracts.treasuryVaults ?? []).map((id, i) => ({
            name: ["Vault Alpha", "Vault Beta", "Vault Gamma"][i] ?? `Vault ${i + 1}`,
            contractId: id,
          }))),
    [state]
  );

  const derived: Derived | null = useMemo(() => {
    if (!vaultAlphaId) return null;
    let muxedId: bigint;
    try {
      muxedId = parseU64(muxedIdText);
    } catch (err) {
      return { ok: false, error: errorText(err, "Invalid sub-account ID") };
    }
    let waterfall: WaterfallPreview;
    try {
      waterfall = previewWaterfall(plainDecimal(amountText), xlmPrice);
    } catch (err) {
      return { ok: false, error: errorText(err, "Invalid XLM amount") };
    }
    try {
      const wAddress = encodeSubAccountAddress(vaultAlphaId, muxedId);
      return { ok: true, wAddress, muxedId: muxedId.toString(), qr: encodeQr(wAddress, "M"), waterfall };
    } catch (err) {
      return { ok: false, error: errorText(err, "Could not encode the W... address") };
    }
  }, [vaultAlphaId, muxedIdText, amountText, xlmPrice]);

  const decoded: { ok: true; value: DecodedSubAccount } | { ok: false; error: string } | null = useMemo(() => {
    const text = decodeInput.trim();
    if (!text) return null;
    try {
      return { ok: true, value: decodeSubAccountAddress(text, knownVaults) };
    } catch (err) {
      return { ok: false, error: errorText(err, "Invalid W... address") };
    }
  }, [decodeInput, knownVaults]);

  const onCopy = async (text: string) => {
    const ok = await copyText(text);
    setCopied(ok ? "ok" : "fail");
    window.setTimeout(() => setCopied(null), 1600);
  };

  const qrDim = derived?.ok ? derived.qr.size + QR_BORDER * 2 : 0;
  const activePreset = PRESETS.find(([id]) => id === muxedIdText.trim());

  return (
    <div className="grid gap-5 lg:grid-cols-5">
      <div className="min-w-0 space-y-3 lg:col-span-3">
        <div className="flex flex-wrap items-center gap-2">
          {PRESETS.map(([id, label]) => (
            <button
              key={id}
              type="button"
              onClick={() => setMuxedIdText(id)}
              className={`whitespace-nowrap rounded-full border px-3 py-1 text-[11px] font-medium ${
                muxedIdText.trim() === id
                  ? "border-[#F59E0B]/60 bg-[#F59E0B]/15 text-[#F59E0B]"
                  : "border-slate-700 bg-[#090C12] text-slate-300 hover:border-slate-500"
              }`}
            >
              #{id} {label}
            </button>
          ))}
          <span className="whitespace-nowrap text-[11px] text-slate-400">
            {activePreset ? "preset" : "custom u64"}
          </span>
        </div>
        <div className="grid gap-3 sm:grid-cols-[1fr_9rem]">
          <label className="block text-xs text-slate-400">
            Sub-account ID (unsigned 64-bit, 0 to 18446744073709551615)
            <input
              type="text"
              inputMode="numeric"
              data-testid="muxed-id-input"
              value={muxedIdText}
              onChange={(e) => setMuxedIdText(e.target.value)}
              className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none"
            />
          </label>
          <label className="block text-xs text-slate-400">
            Deposit (XLM)
            <input
              type="text"
              inputMode="decimal"
              data-testid="muxed-amount-input"
              value={amountText}
              onChange={(e) => setAmountText(e.target.value)}
              className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none"
            />
          </label>
        </div>

        {!derived ? (
          <p className="text-xs text-slate-400">Waiting for the Vault Alpha contract ID from /api/state...</p>
        ) : !derived.ok ? (
          <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">
            {derived.error}
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-[10rem_1fr]">
            <svg
              data-testid="muxed-qr"
              role="img"
              aria-label={`QR code for ${derived.wAddress}`}
              viewBox={`0 0 ${qrDim} ${qrDim}`}
              shapeRendering="crispEdges"
              className="h-40 w-40 rounded-md"
            >
              <rect width={qrDim} height={qrDim} fill="#FFFFFF" />
              <path d={qrToSvgPath(derived.qr, QR_BORDER)} fill="#090C12" />
            </svg>
            <div className="min-w-0 space-y-2.5">
              <div className="space-y-1 rounded-lg bg-[#090C12] p-3 text-xs">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-slate-400">
                    Vault Alpha <span className="mono-tabular">#{derived.muxedId}</span> deposit address
                  </span>
                  <button
                    type="button"
                    onClick={() => void onCopy(derived.wAddress)}
                    className={`whitespace-nowrap rounded-md border px-2.5 py-0.5 text-[11px] font-medium ${
                      copied === "ok"
                        ? "border-[#10B981]/60 bg-[#10B981]/15 text-[#10B981]"
                        : copied === "fail"
                          ? "border-[#EF4444]/60 bg-[#EF4444]/15 text-[#EF4444]"
                          : "border-slate-700 text-slate-200 hover:border-[#F59E0B]/60"
                    }`}
                  >
                    {copied === "ok" ? "Copied" : copied === "fail" ? "Copy blocked" : "Copy W..."}
                  </button>
                </div>
                <div data-testid="muxed-derived-w" className="mono-tabular break-all text-[#F59E0B]">
                  {derived.wAddress}
                </div>
                <div className="mono-tabular text-[10px] text-slate-400">
                  QR v{derived.qr.version}-{derived.qr.ecl} · {derived.qr.size}x{derived.qr.size} modules · mask{" "}
                  {derived.qr.mask} · rendered locally, no external library
                </div>
              </div>
              <table className="mono-tabular w-full text-[11px]" data-testid="muxed-waterfall">
                <thead>
                  <tr className="text-left text-slate-400">
                    <th className="pb-1 font-normal">Bucket</th>
                    <th className="pb-1 text-right font-normal">Split</th>
                    <th className="pb-1 text-right font-normal">XLM</th>
                    <th className="pb-1 text-right font-normal">Stroops</th>
                    <th className="pb-1 text-right font-normal">USD</th>
                  </tr>
                </thead>
                <tbody>
                  {derived.waterfall.rows.map((row) => {
                    const style = BUCKET_STYLE[row.bucket]!;
                    return (
                      <tr key={row.bucket} className="border-t border-slate-800/70">
                        <td className="py-1">
                          <span
                            className="mr-1.5 inline-block h-2 w-2 rounded-sm"
                            style={{ backgroundColor: style.color }}
                          />
                          <span className="text-slate-300">{style.label}</span>
                        </td>
                        <td className="py-1 text-right text-slate-400">{row.bps / 100}%</td>
                        <td className="py-1 text-right text-slate-200">{row.xlm}</td>
                        <td className="py-1 text-right text-slate-400">{formatInt(row.stroops.toString())}</td>
                        <td className="py-1 text-right text-[#10B981]">
                          {row.usd === null ? "-" : `$${row.usd.toFixed(4)}`}
                        </td>
                      </tr>
                    );
                  })}
                  <tr className="border-t border-slate-700">
                    <td className="py-1 text-slate-300">Total</td>
                    <td className="py-1 text-right text-slate-400">100%</td>
                    <td className="py-1 text-right text-slate-200">{derived.waterfall.totalXlm}</td>
                    <td className="py-1 text-right text-slate-400">
                      {formatInt(derived.waterfall.totalStroops.toString())}
                    </td>
                    <td className="py-1 text-right text-[#10B981]">
                      {derived.waterfall.totalUsd === null ? "-" : `$${derived.waterfall.totalUsd.toFixed(4)}`}
                    </td>
                  </tr>
                </tbody>
              </table>
              <p className="text-[10px] text-slate-400">
                Mirrors <code className="mono-tabular">SplitRule::partition</code>: ColdPq and the time-locked reserve are floored and
                AgentHot takes the remainder. USD at the live Reflector XLM/USD{" "}
                {xlmPrice === null ? "price (unavailable)" : `$${xlmPrice.toFixed(4)}`}. Preview only; the live deposit
                is in Tab 4.
              </p>
            </div>
          </div>
        )}
      </div>

      <div className="min-w-0 space-y-3 lg:col-span-2">
        <label className="block text-xs text-slate-400">
          Decode any W... address
          <textarea
            data-testid="muxed-decode-input"
            rows={3}
            value={decodeInput}
            placeholder={plain ? "Paste a unique deposit address (W..., no memo needed)" : "Paste a CAP-84 W... muxed contract address"}
            onChange={(e) => setDecodeInput(e.target.value)}
            className="mono-tabular mt-1 w-full resize-none break-all rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-xs text-[#F4F1EA] placeholder:text-slate-400 focus:border-[#F59E0B] focus:outline-none"
          />
        </label>
        <div className="flex flex-wrap gap-2">
          {derived?.ok && (
            <button
              type="button"
              onClick={() => setDecodeInput(derived.wAddress)}
              className="whitespace-nowrap rounded-full border border-slate-700 bg-[#090C12] px-3 py-1 text-[11px] text-slate-300 hover:border-slate-500"
            >
              Use derived address
            </button>
          )}
          {state?.sampleMuxedAddress && (
            <button
              type="button"
              onClick={() => setDecodeInput(state.sampleMuxedAddress ?? "")}
              className="whitespace-nowrap rounded-full border border-slate-700 bg-[#090C12] px-3 py-1 text-[11px] text-slate-300 hover:border-slate-500"
            >
              Sample #4021
            </button>
          )}
        </div>
        <div data-testid="muxed-decode-result">
          {!decoded ? (
            <p className="text-xs text-slate-400">
              The base contract is checked against Vault Alpha, Vault Beta and Vault Gamma.
            </p>
          ) : !decoded.ok ? (
            <div className="rounded-lg border border-[#EF4444]/40 bg-[#EF4444]/10 p-3 text-xs text-[#EF4444]">
              {decoded.error}
            </div>
          ) : (
            <div
              className={`space-y-1.5 rounded-lg border p-3 text-xs ${
                decoded.value.isKnownVault ? "border-[#10B981]/40 bg-[#10B981]/10" : "border-[#F59E0B]/40 bg-[#F59E0B]/10"
              }`}
            >
              <div
                className={`font-semibold ${decoded.value.isKnownVault ? "text-[#10B981]" : "text-[#F59E0B]"}`}
              >
                {decoded.value.isKnownVault ? `TARGETS ${decoded.value.vaultName?.toUpperCase()}` : "EXTERNAL CONTRACT"}
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-slate-400">Base contract</span>
                <span className="mono-tabular text-slate-200" title={decoded.value.contractId}>
                  {shortHash(decoded.value.contractId, 10, 8)}
                </span>
              </div>
              <div className="flex justify-between gap-3">
                <span className="text-slate-400">u64 sub-account ID</span>
                <span className="mono-tabular break-all text-right text-[#F59E0B]">{decoded.value.muxedId}</span>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

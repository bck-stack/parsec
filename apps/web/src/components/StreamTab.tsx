import { encodeSubAccountAddress } from "@parsec/sdk/browser";
import { COPY, type UiMode } from "../copy.js";
import { formatInt, formatXlm, shortHash } from "../format.js";
import type { ParsecState } from "../types.js";
import { type MeteredStream, STREAM_TOKENS } from "../useMeteredStream.js";
import { MuxedAddressStudio } from "./MuxedAddressStudio.js";
import { WaterfallBar } from "./WaterfallBar.js";
import { ErrorNote, Panel, TxLink } from "./ui.js";

export function StreamTab({ state, mode, stream }: { state: ParsecState | null; mode: UiMode; stream: MeteredStream }) {
  const copy = COPY[mode];
  const {
    prompt, setPrompt, streaming, streamText, streamSource, streamSeq, streamStartSeq, cursorSource, cumulativeStroops, usdCost, meteringPrice,
    voucherSigHex, voucherSigner, settling, settleResult, streamError, startStream, settleOnChain,
  } = stream;
  const lockdownActive = Boolean(state?.fleet?.lockdownActive);
  const vaultAlpha = state?.vaults[0] ?? null;
  const channelRecipientW =
    state?.channel?.recipientAddress && state.channel.recipientMuxedId
      ? encodeSubAccountAddress(state.channel.recipientAddress, state.channel.recipientMuxedId)
      : (state?.sampleMuxedAddress ?? "");
  const xlmPrice = meteringPrice ?? state?.priceGuard?.priceUsd ?? null;

  return (
    <section className="grid gap-6 lg:grid-cols-2">
      <Panel title={copy.panels.stream}>
        <label className="block text-xs text-slate-400">
          Prompt
          <input
            type="text"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            className="mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none"
          />
        </label>
        <div className="space-y-1.5 rounded-lg bg-[#090C12] p-3 text-xs">
          <div className="flex justify-between gap-3">
            <span className="text-slate-400">Channel #{state?.activeChannelId ?? "1"} recipient (fixed on-chain)</span>
            <span className="mono-tabular text-[#F59E0B]">{shortHash(channelRecipientW, 10, 8)}</span>
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-slate-400">On-chain cursor</span>
            <span className="mono-tabular text-slate-200">
              last_seq {state?.channel?.lastSeq ?? "-"} · settled{" "}
              {formatXlm(state?.channel?.settledStroops)} / {formatXlm(state?.channel?.depositStroops)} XLM
            </span>
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-slate-400">Metering rate</span>
            <span className="mono-tabular text-slate-200">
              10,000 stroops/token · {xlmPrice !== null ? `$${xlmPrice.toFixed(4)} XLM/USD (Reflector)` : "price unavailable"}
            </span>
          </div>
          <div className="flex justify-between gap-3">
            <span className="text-slate-400">Voucher signer</span>
            <span className="mono-tabular text-right text-slate-200">
              {voucherSigner === "server" ? "server (legacy fallback)" : "your browser, server verifies"}
            </span>
          </div>
        </div>
        <p className="text-[11px] leading-relaxed text-slate-400">
          Client-signed monotonic Ed25519 voucher batch (verified per token before release). Your browser
          generates a fresh Ed25519 session key, registers only its public key, and signs one voucher per token;
          the API checks each signature before it releases that token. On settle the API countersigns the last
          verified voucher with the private channel key. No voucher seed is published or bundled. A hosted language
          model writes the text; if it is unavailable, a fixed text is streamed and labelled as such.
        </p>
        <div className="flex flex-wrap gap-3">
          <button
            type="button"
            disabled={streaming}
            onClick={() => void startStream()}
            className="rounded-lg bg-[#F59E0B] px-4 py-2 text-xs font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-50"
          >
            {streaming ? "Streaming..." : `Stream up to ${STREAM_TOKENS} Tokens (0 gas per token)`}
          </button>
          <button
            type="button"
            disabled={settling || streaming || !voucherSigHex}
            onClick={() => void settleOnChain()}
            className="rounded-lg border border-[#10B981]/60 bg-[#10B981]/15 px-4 py-2 text-xs font-semibold text-[#10B981] hover:bg-[#10B981]/25 disabled:opacity-40"
          >
            {settling ? "Settling + reconciling..." : "Settle On-Chain"}
          </button>
        </div>
        <ErrorNote message={streamError} />
        {settleResult && (
          <div className="space-y-2 rounded-lg border border-[#10B981]/40 bg-[#10B981]/10 p-3.5">
            <div className="text-xs font-semibold text-[#10B981]">
              Settled {formatInt(settleResult.deltaStroops)} stroops to{" "}
              <span className="mono-tabular">{shortHash(settleResult.subAccountW, 8, 8)}</span>
            </div>
            <TxLink label="1. settle_voucher (SAC -> W...)" hash={settleResult.txHash} url={settleResult.explorerUrl} />
            {settleResult.reconcileTxHash && settleResult.reconcileExplorerUrl ? (
              <TxLink
                label="2. reconcile_direct_muxed_deposit (70/20/10)"
                hash={settleResult.reconcileTxHash}
                url={settleResult.reconcileExplorerUrl}
              />
            ) : (
              <div className="text-xs text-[#EF4444]">
                Reconcile not applied: {settleResult.reconcileError ?? "no delta"}
              </div>
            )}
          </div>
        )}
      </Panel>

      <Panel title={copy.panels.meter}>
        <div className="grid grid-cols-3 gap-3 rounded-lg bg-[#090C12] p-3 text-xs">
          <div>
            <div className="text-slate-400">Voucher seq</div>
            <div className="mono-tabular text-base font-semibold text-[#F59E0B]">#{streamSeq}</div>
            {streamStartSeq !== null && (
              <div className="text-[10px] text-slate-400">
                resumed from {streamStartSeq} ({cursorSource})
              </div>
            )}
          </div>
          <div>
            <div className="text-slate-400">Cumulative stroops</div>
            <div className="mono-tabular text-base font-semibold">{formatInt(cumulativeStroops)}</div>
          </div>
          <div>
            <div className="text-slate-400">This stream (USD)</div>
            <div className="mono-tabular text-base font-semibold text-[#10B981]">
              {usdCost !== null ? `$${usdCost}` : "-"}
            </div>
          </div>
        </div>
        <div className="min-h-28 rounded-lg border border-slate-800 bg-[#090C12] p-3 text-sm text-slate-200">
          {streamText || "Start a stream to receive tokens, each paired with a signed Ed25519 voucher."}
        </div>
        {streamSource && (
          <div className="text-xs text-slate-400" data-testid="stream-source">
            {streamSource.model ? `Written by ${streamSource.model}` : `Source: ${streamSource.source}`}
          </div>
        )}
        <div className="mono-tabular text-xs text-slate-400">
          Latest Ed25519 voucher sig: <span className="text-slate-300">{shortHash(voucherSigHex, 16, 12)}</span>
        </div>
        <div className="space-y-2 border-t border-slate-800 pt-3">
          <div className="text-xs text-slate-400">
            {vaultAlpha?.name ?? "Vault Alpha"} waterfall (updates after settlement)
          </div>
          <WaterfallBar buckets={vaultAlpha?.buckets ?? settleResult?.updatedBuckets ?? null} locked={lockdownActive} />
        </div>
      </Panel>

      <div className="min-w-0 lg:col-span-2">
        <Panel
          title={copy.panels.studio}
          aside={
            <span className="whitespace-nowrap rounded bg-[#F59E0B]/15 px-2 py-0.5 text-[10px] font-semibold text-[#F59E0B]">
              LOCAL · 0 XLM
            </span>
          }
        >
          <MuxedAddressStudio state={state} mode={mode} />
        </Panel>
      </div>
    </section>
  );
}

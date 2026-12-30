import { useMemo, useState } from "react";
import { Keypair } from "@stellar/stellar-sdk";
import type { UiMode } from "../copy.js";
import { EXPLORER, contractUrl, copyText, shortHash } from "../format.js";
import { type OpenKey, payWithOpenKey, reportLeakedKey, xlmText } from "../openKey.js";
import { useOwnVault } from "../ownVault.js";
import { VERDICT, plainReason } from "./AgentChat.js";

type Action = "take" | "shop" | "report";
interface Entry {
  action: Action;
  verdict: "paid" | "blocked" | "failed" | "handed_in";
  text: string;
  url: string | null;
}

const STROOPS = 10_000_000;
const SHOP_XLM = 0.1;
const CARD = "w-full rounded-xl border border-slate-700 bg-[#090C12] px-4 py-3 text-left hover:border-slate-500 disabled:opacity-60";

/**
 * The secret key of a real agent, for everybody. The visitor signs with it in this browser, and the
 * vault contract answers. The key can be handed in for the reward, which ends it and brings the next.
 */
export function StolenKey({ mode, openKey, reload }: { mode: UiMode; openKey: OpenKey; reload: () => Promise<void> }) {
  const plain = mode === "plain";
  const { params } = useOwnVault();
  const [busy, setBusy] = useState<Action | null>(null);
  const [copied, setCopied] = useState(false);
  const [log, setLog] = useState<Entry[]>([]);
  const mine = useMemo(() => Keypair.random().publicKey(), []);
  const [to, setTo] = useState(mine);
  const all = Math.floor(openKey.holdings.xlm);

  const act = async (action: Action) => {
    setBusy(action);
    let entry: Entry;
    try {
      if (action === "report") {
        const done = await reportLeakedKey({ vaultId: openKey.vaultId, agentSecret: openKey.agentSecret, finder: to });
        entry = { action, verdict: "handed_in", text: `${xlmText(done.rewardXlm)} paid to ${shortHash(to, 5, 4)}. This key can never pay again. Key number ${openKey.round + 1} is up now.`, url: done.explorerUrl };
      } else {
        const amount = action === "take" ? all : SHOP_XLM;
        const done = await payWithOpenKey(openKey, params!.xlmSacId, action === "take" ? to : openKey.shop, BigInt(Math.round(amount * STROOPS)));
        const what = `${amount} XLM to ${action === "take" ? shortHash(to, 5, 4) : "the approved shop"}`;
        if (done.status === "refused") {
          const reason = done.code === 7 || done.code === 9 ? "somebody handed this key in" : plainReason(done.code, openKey.limits, false);
          entry = { action, verdict: "blocked", text: `${what}. ${plain && reason ? `The wallet said no: ${reason} (#${done.code}).` : `#${done.code} TreasuryError::${done.name}`}`, url: done.explorerUrl };
        } else if (done.status === "paid") entry = { action, verdict: "paid", text: `${what}. That is what this key is for.`, url: done.explorerUrl };
        else entry = { action, verdict: "failed", text: done.reason, url: null };
      }
    } catch (e) {
      entry = { action, verdict: "failed", text: e instanceof Error ? e.message : "That did not work", url: null };
    }
    setLog((l) => [entry, ...l].slice(0, 6));
    await reload().catch(() => undefined);
    setBusy(null);
  };

  const row = (action: Action, title: string, text: string, primary = false) => (
    <button type="button" disabled={busy !== null || !params} onClick={() => void act(action)} className={primary ? `${CARD} border-[#F59E0B] bg-[#F59E0B] text-[#090C12] hover:border-[#FBBF24] hover:bg-[#FBBF24]` : CARD} data-testid={`key-${action}`}>
      <span className="block text-base font-semibold">{busy === action ? "Signing and sending..." : title}</span>
      <span className={`block text-xs ${primary ? "text-[#090C12]/80" : "text-slate-400"}`}>{text}</span>
    </button>
  );

  return (
    <div className="space-y-4" data-testid="stolen-key">
      <div>
        <p className="text-sm text-slate-300">
          {plain
            ? "This is the secret key of a real agent. It is public on purpose. Use it here or in your own tools."
            : "Ed25519 seed of an agent registered on this vault with key_signs = true. Any Stellar SDK or stock x402 client can sign transfers for the vault with it."}
        </p>
        <div className="mt-2 flex items-start gap-3 rounded-xl border border-[#EF4444]/50 bg-[#EF4444]/5 p-3">
          <code className="mono-tabular min-w-0 flex-1 break-all text-sm text-slate-100" data-testid="open-secret">
            {openKey.agentSecret}
          </code>
          <button type="button" className="shrink-0 text-sm font-medium text-[#F59E0B] underline" onClick={() => void copyText(openKey.agentSecret).then(setCopied)}>
            {copied ? "Copied" : "Copy"}
          </button>
        </div>
      </div>
      {openKey.nextKeyAt && (
        <p className="rounded-xl border border-slate-700 p-3 text-sm text-slate-200" data-testid="next-key">
          Somebody handed this key in, so it pays nothing any more. The next one comes at {new Date(openKey.nextKeyAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}.
        </p>
      )}
      <div className="space-y-2">
        {row("take", `Send all ${all} XLM to yourself`, "Signed with the key above, in this browser", true)}
        <div className="grid gap-2 sm:grid-cols-2">
          {row("shop", `Spend ${SHOP_XLM} XLM at the shop`, `The one address it may pay, up to $${openKey.limits.dailyUsd.toFixed(2)} in 24 hours`)}
          {row("report", `Hand the key in for ${xlmText(openKey.rewardXlm)}`, "Ends this key for good and pays you for it. Every payment made with it today lowers the reward")}
        </div>
      </div>
      <ul className="space-y-2" aria-live="polite" data-testid="key-log">
        {log.map((e, i) => (
          <li key={log.length - i} className="flex flex-wrap items-baseline gap-x-3 gap-y-1 rounded-xl border border-slate-800 bg-[#090C12] p-3 text-sm text-slate-300">
            <span className={`rounded-md px-2.5 py-1 text-base font-bold ${e.verdict === "handed_in" ? VERDICT.paid.className : VERDICT[e.verdict].className}`}>{e.verdict === "handed_in" ? "KEY ENDED" : VERDICT[e.verdict].text}</span>
            <span className="min-w-0 flex-1 basis-52 break-words">
              {e.text}{" "}
              {e.url && (
                <a className="whitespace-nowrap text-[#F59E0B] underline" href={e.url} target="_blank" rel="noreferrer">
                  See it on Stellar
                </a>
              )}
            </span>
          </li>
        ))}
      </ul>
      <details className="text-xs text-slate-400">
        <summary className="cursor-pointer">Your address and the wallet's</summary>
        <label className="mt-2 block">
          Money goes to
          <input value={to} onChange={(e) => setTo(e.target.value.trim())} className="mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-slate-100" data-testid="key-to" />
        </label>
        <p className="mt-2">
          {to === mine ? "A fresh address made for this page. Put your own Testnet address here to keep the reward. " : ""}
          <a className="underline" href={contractUrl(openKey.vaultId)} target="_blank" rel="noreferrer">
            The wallet contract
          </a>{" "}
          and{" "}
          <a className="underline" href={`${EXPLORER}/account/${openKey.refused.account}`} target="_blank" rel="noreferrer">
            every refused attempt
          </a>{" "}
          are on Stellar Testnet. Attempts made with other tools and my own tests are not in the count.
        </p>
      </details>
    </div>
  );
}

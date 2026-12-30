import { type ChangeEvent, type ReactNode, Suspense, lazy, useEffect, useState } from "react";
import type { UiMode } from "../copy.js";
import { contractUrl, copyText, formatXlm, shortHash } from "../format.js";
import {
  type Asset,
  type OwnVault,
  type Owner,
  addMoney,
  changeRules,
  createVault,
  forgetOwner,
  freezeWallet,
  hideRules,
  refreshVault,
  replaceCard,
  selectVault,
  setSharedCap,
  turnAutoStop, turnSwitch,
  useOwnVault,
  withdrawSavings,
} from "../ownVault.js";
import { SPLIT_PRESETS } from "@parsec/sdk/browser";
import { downloadKey, keyText } from "../keyFile.js";
import { isTelegramMiniApp } from "../telegramWebApp.js";
import { ConnectAgent } from "./ConnectAgent.js";
import { AddressNote } from "./AddressNote.js";
import { useCardWatch } from "../useCardWatch.js";
import { plainDecimal } from "../format";

const BUTTON = "rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-200 hover:border-slate-500 disabled:opacity-50";
const FIELD = "mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-slate-100 focus:border-[#F59E0B] focus:outline-none";
/** Test USDC of Circle, for whoever wants to send more to the wallet. */
const USDC_FAUCET = "https://faucet.circle.com";

function Figure({ value, more, label }: { value: string; more: string; label: string }) {
  return (
    <div className="min-w-0">
      <dt className="mono-tabular text-base font-semibold text-slate-100">{value}</dt>
      <dd className="mono-tabular text-xs text-slate-300">{more}</dd>
      <dd className="text-xs text-slate-400">{label}</dd>
    </div>
  );
}

function Section({ title, testId, children }: { title: string; testId?: string; children: ReactNode }) {
  return (
    <details className="border-t border-slate-800 pt-3 text-sm text-slate-300" data-testid={testId}>
      <summary className="cursor-pointer text-sm font-medium text-slate-200">{title}</summary>
      <div className="mt-3 space-y-3">{children}</div>
    </details>
  );
}

/** With its QR code, loaded when somebody opens a card. */
const PaperCard = lazy(async () => ({ default: (await import("./StopCard.js")).PaperCard }));

function CardOnScreen({ owner, stopCardId }: { owner: Owner; stopCardId: string }) {
  useCardWatch(owner.killSwitch.contractId, () => void refreshVault());
  return (
    <Suspense fallback={<p className="text-xs text-slate-400">Drawing the card...</p>}>
      <PaperCard owner={owner.killSwitch.contractId} secretHex={owner.cardSecretHex!} stopCardId={stopCardId} />
    </Suspense>
  );
}

/** The stop on paper, for whoever stands next to the owner's desk. */
function StopCard({ owner, stopCardId }: { owner: Owner; stopCardId: string }) {
  const { busy } = useOwnVault();
  const [open, setOpen] = useState(false);
  if (owner.killSwitch.stoppedByCard) return <p className="text-sm text-slate-200">Stopped with the card. Its secret is public now, so letting your agents work again also makes a new card.</p>;
  return (
    <div className="space-y-3 border-t border-slate-800 pt-3 text-sm">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        {owner.cardSecretHex && (
          <button type="button" className="font-medium text-[#F59E0B] underline" onClick={() => setOpen(!open)} aria-expanded={open} data-testid="show-card">
            {open ? "Hide the stop card" : "Print a stop card"}
          </button>
        )}
        <button type="button" disabled={busy !== null || owner.killSwitch.frozen} className="text-xs text-slate-400 underline disabled:opacity-50" onClick={() => void replaceCard()} data-testid="replace-card">
          {busy === "set_card" ? "Signing..." : owner.cardSecretHex ? "Lost it? Make a new one" : "Make a stop card"}
        </button>
      </div>
      {open && owner.cardSecretHex ? (
        <CardOnScreen owner={owner} stopCardId={stopCardId} />
      ) : (
        <p className="text-xs leading-relaxed text-slate-400">Give it to someone you trust. Whoever scans it can stop your agents without your key, and can do nothing else.</p>
      )}
    </div>
  );
}

/** The stop that nobody has to press. */
function AutoStop({ owner }: { owner: Owner }) {
  const { busy } = useOwnVault();
  const { autoStop } = owner;
  if (autoStop?.stop && owner.killSwitch.frozen) {
    return (
      <p className="text-sm text-slate-200" data-testid="auto-stopped">
        Your agents tried {autoStop.stop.refused} payments that you do not allow, so the card stopped all of them.{" "}
        <a className="text-[#F59E0B] underline" href={autoStop.stop.explorerUrl} target="_blank" rel="noreferrer">
          See the stop on Stellar
        </a>
      </p>
    );
  }
  return (
    <label className="flex items-start gap-2 border-t border-slate-800 pt-3 text-sm text-slate-200">
      <input type="checkbox" className="mt-1 accent-[#F59E0B]" checked={Boolean(autoStop)} disabled={busy !== null || owner.killSwitch.frozen} onChange={(e) => void turnAutoStop(e.target.checked)} data-testid="auto-stop" />
      <span>
        Stop them automatically after 3 refused payments in one hour
        <span className="block text-xs leading-relaxed text-slate-400" data-testid="auto-stop-count">
          {autoStop ? `On. ${autoStop.refused} of ${autoStop.limit} so far.` : "This server then keeps your stop card, sealed, and uses it. A card can only stop, never pay."}
        </span>
      </span>
    </label>
  );
}

/** What all wallets may spend together. Each one keeps its own limits below it. */
function SharedCap({ owner }: { owner: Owner }) {
  const { busy } = useOwnVault();
  const cap = owner.killSwitch.sharedCap;
  const [value, setValue] = useState(String(cap?.capUsd ?? ""));
  if (owner.vaults.length < 2 && !cap) return null;
  return (
    <form
      className="flex flex-wrap items-end gap-2 border-t border-slate-800 pt-3"
      onSubmit={(e) => {
        e.preventDefault();
        void setSharedCap(Number(plainDecimal(value)));
      }}
      data-testid="shared-cap"
    >
      <label className="min-w-0 flex-1 basis-40 text-xs text-slate-400">
        All wallets together, per 24 hours, $
        <input className={FIELD} inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="no shared limit" data-testid="shared-cap-usd" />
      </label>
      <button type="submit" disabled={busy !== null || !value || Number(plainDecimal(value)) === cap?.capUsd} className={BUTTON}>
        {busy === "set_shared_cap" ? "Signing..." : "Sign"}
      </button>
      {cap && (
        <p className="basis-full text-xs text-slate-400">
          <span className="mono-tabular text-slate-200">${cap.spentUsd.toFixed(2)}</span> of ${cap.capUsd} spent in the last 24 hours.{" "}
          <button type="button" disabled={busy !== null} className="underline disabled:opacity-50" onClick={() => void setSharedCap(null).then(() => setValue(""))}>
            Take it away
          </button>
        </p>
      )}
    </form>
  );
}

/** The one control for every wallet of this owner. */
export function KillSwitch({ owner, plain }: { owner: Owner; plain: boolean }) {
  const { busy, params } = useOwnVault();
  const { frozen, contractId } = owner.killSwitch;
  const working = busy === "freeze_all" || busy === "resume_all";
  const count = owner.vaults.length;
  return (
    <div className={`space-y-2 rounded-xl border p-3 ${frozen ? "border-[#EF4444]/60 bg-[#EF4444]/10" : "border-slate-700 bg-[#111622]"}`} data-testid="kill-switch">
      <button
        type="button"
        disabled={busy !== null}
        onClick={() => void turnSwitch(!frozen)}
        data-testid="stop-all"
        className={`min-h-12 w-full rounded-lg px-4 py-3 text-base font-semibold disabled:opacity-60 ${frozen ? "bg-[#10B981] text-[#090C12] hover:bg-[#34D399]" : "bg-[#EF4444] text-[#090C12] hover:bg-[#F87171]"}`}
      >
        {working ? "Signing..." : frozen ? "Let my agents work again" : "Stop all my agents"}
      </button>
      <p className="text-xs leading-relaxed text-slate-400">
        {plain
          ? `One signature, and no agent can pay from ${count === 1 ? "your wallet or any other you open here" : `any of your ${count} wallets`}. The switch is a contract of its own:`
          : "pq_freeze_all on parsec-kill-switch. Every vault of this owner asks it before each agent payment. It is also an OpenZeppelin smart-account policy, so accounts made elsewhere can follow it:"}{" "}
        <a className="mono-tabular text-slate-300 underline" href={contractUrl(contractId)} target="_blank" rel="noreferrer">
          {shortHash(contractId, 6, 4)}
        </a>
      </p>
      {params?.stopCardId && <StopCard owner={owner} stopCardId={params.stopCardId} />}
      {params?.stopCardId && owner.cardSecretHex && <AutoStop owner={owner} />}
      <SharedCap owner={owner} />
    </div>
  );
}

/** Tabs of the owner's wallets, and one more wallet with the rules of the one on screen. */
function Wallets({ owner, vault }: { owner: Owner; vault: OwnVault }) {
  const { busy, step } = useOwnVault();
  const { perTxUsd, dailyUsd, payees, split } = vault;
  return (
    <div className="flex flex-wrap items-center gap-2">
      <div role="radiogroup" aria-label="Your wallets" className="flex flex-wrap gap-2">
        {owner.vaults.map((v, i) => (
          <button
            key={v.contractId}
            type="button"
            role="radio"
            aria-checked={v.contractId === vault.contractId}
            disabled={busy !== null}
            onClick={() => selectVault(v.contractId)}
            className={`rounded-full px-3 py-1.5 text-sm font-medium ${v.contractId === vault.contractId ? "bg-slate-200 text-[#090C12]" : "border border-slate-700 text-slate-300"}`}
          >
            Wallet {i + 1}
          </button>
        ))}
      </div>
      <button type="button" disabled={busy !== null} onClick={() => void createVault({ perTxUsd, dailyUsd, payees, ...(split ? { split } : {}) })} className="px-1 py-1.5 text-sm text-[#F59E0B] underline disabled:opacity-60" data-testid="open-another">
        {busy === "create" ? (step ?? "Opening...") : "Open another wallet"}
      </button>
    </div>
  );
}

function Payees({ vault, supplier, seller }: { vault: OwnVault; supplier: string | null; seller: { name: string; payTo: string } | null }) {
  const { busy } = useOwnVault();
  const [adding, setAdding] = useState("");
  const nameOf = (p: string) => (p === supplier ? "the API supplier" : p === seller?.payTo ? `${seller.name}, another company` : p.startsWith("M") ? "one customer number of an account" : "");
  return (
    <Section title={`Who your agents may pay (${vault.payees.length})`} testId="own-payees">
      <ul className="space-y-2">
        {vault.payees.map((p) => (
          <li key={p} className="flex flex-wrap items-center justify-between gap-2">
            <span className="min-w-0">
              <span className="mono-tabular text-slate-200" title={p}>
                {shortHash(p, 6, 6)}
              </span>{" "}
              <span className="text-xs text-slate-400">{nameOf(p)}</span>
            </span>
            {vault.payees.length > 1 && (
              <button type="button" disabled={busy !== null} className="text-xs text-slate-400 underline disabled:opacity-50" onClick={() => void changeRules({ payees: vault.payees.filter((x) => x !== p) })}>
                Remove
              </button>
            )}
          </li>
        ))}
      </ul>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          void changeRules({ addPayee: adding }).then(() => setAdding(""));
        }}
      >
        <label className="min-w-0 flex-1 basis-56 text-xs text-slate-400">
          Approve another address
          <input className={`${FIELD} mono-tabular`} value={adding} onChange={(e) => setAdding(e.target.value.trim())} placeholder="G..., C... or M..." data-testid="own-payee-add" />
        </label>
        <button type="submit" disabled={busy !== null || !adding} className={BUTTON}>
          {busy === "set_payees" ? "Signing..." : "Sign"}
        </button>
      </form>
      <AddressNote address={adding} />
      <p className="text-xs text-slate-400">An M... address is one customer number of an account, at an exchange for example. Then only that number can be paid, and it takes the place of the plain address.</p>
    </Section>
  );
}

/** One number on the ledger instead of the limits and the list. */
function HideRules({ vault }: { vault: OwnVault }) {
  const { busy } = useOwnVault();
  return (
    <Section title={vault.hidden ? "Your limits and payees are hidden" : "Hide the limits and the payees"} testId="own-hide">
      <p className="text-xs leading-relaxed text-slate-400" data-testid="hide-state">
        {vault.hidden ? (
          <>
            Stellar holds one number instead of them: <span className="mono-tabular break-all text-slate-200">{vault.hidden.rootHex}</span>. They are only in this browser and in your key file. Before a new payee is paid, this browser proves that it is on the list, without
            showing the list or the real limits.
          </>
        ) : (
          "Anybody can read on Stellar how much your agent may spend and whom it may pay. Hidden, Stellar holds one number instead, and the wallet still enforces every limit: each payee needs a proof first, which this browser makes in about a second. The payments themselves stay public."
        )}
      </p>
      <button type="button" disabled={busy !== null} onClick={() => void hideRules(!vault.hidden)} className={BUTTON} data-testid="hide-rules">
        {busy === "hide_rules" ? "Signing..." : vault.hidden ? "Make them public again" : "Hide them"}
      </button>
    </Section>
  );
}

/** How the contract divides deposits, read from the contract. */
function Split({ vault }: { vault: OwnVault }) {
  const on = vault.splitOnLedger;
  if (!on) return null;
  const chosen = SPLIT_PRESETS[vault.split ?? "conservative"];
  const asChosen = on.coldBps === chosen.coldBps && on.reserveBps === chosen.reserveBps && on.hotBps === chosen.hotBps;
  return (
    <p className={`text-xs ${asChosen ? "text-slate-400" : "text-[#EF4444]"}`} data-testid="own-split">
      Of every deposit {on.coldBps / 100}% goes to savings, {on.reserveBps / 100}% is locked and {on.hotBps / 100}% is for the agent.
      {!asChosen && " That is not the split you chose. Take the savings out and open another wallet."}
    </p>
  );
}

function AddMoney({ vault }: { vault: OwnVault }) {
  const { busy } = useOwnVault();
  const [copied, setCopied] = useState(false);
  return (
    <Section title="Add money" testId="own-add-money">
      <button type="button" disabled={busy !== null} onClick={() => void addMoney("test_xlm")} className={BUTTON}>
        {busy === "test_xlm" ? "Adding..." : "Add 20 test XLM"}
      </button>
      <div className="space-y-2">
        <p className="text-xs text-slate-400">
          Or send Testnet XLM or USDC to this address from any wallet that can pay a contract. Circle gives out{" "}
          <a className="underline" href={USDC_FAUCET} target="_blank" rel="noreferrer">
            test USDC
          </a>
          .
        </p>
        <p className="mono-tabular break-all rounded-lg bg-[#111622] p-2 text-xs text-slate-200">{vault.contractId}</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={BUTTON} onClick={() => void copyText(vault.contractId).then(setCopied)}>
            {copied ? "Copied" : "Copy address"}
          </button>
          <button type="button" disabled={busy !== null} onClick={() => void addMoney("collect")} className={BUTTON}>
            {busy === "collect" ? "Looking..." : "I sent it, count it in"}
          </button>
        </div>
      </div>
    </Section>
  );
}

function Withdraw({ vault, sponsor }: { vault: OwnVault; sponsor: string | null }) {
  const { busy } = useOwnVault();
  const [asset, setAsset] = useState<Asset>("XLM");
  const [to, setTo] = useState("");
  const savings = (a: Asset) => BigInt((a === "USDC" ? vault.usdcBuckets : vault.buckets)?.cold_pq ?? 0);
  return (
    <Section title="Take the savings out" testId="own-withdraw">
      <div role="radiogroup" aria-label="Which savings" className="flex gap-2">
        {(["XLM", "USDC"] as const).map((a) => (
          <button
            key={a}
            type="button"
            role="radio"
            aria-checked={asset === a}
            onClick={() => setAsset(a)}
            className={`rounded-full px-3 py-1.5 text-sm ${asset === a ? "bg-slate-200 text-[#090C12]" : "border border-slate-700 text-slate-300"}`}
          >
            {formatXlm(savings(a), 2)} {a}
          </button>
        ))}
      </div>
      <label className="block text-xs text-slate-400">
        Send them to
        <input className={`${FIELD} mono-tabular`} value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="G... or C... address on Testnet" data-testid="own-withdraw-to" />
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <button type="button" disabled={busy !== null || savings(asset) === 0n || !to} onClick={() => void withdrawSavings(asset, to)} className={BUTTON}>
          {busy === "withdraw" ? "Signing..." : "Sign and send"}
        </button>
        {sponsor && !to && (
          <button type="button" className="text-xs text-slate-400 underline" onClick={() => setTo(sponsor)}>
            No Testnet account? Send it back to the one that paid it in
          </button>
        )}
      </div>
    </Section>
  );
}

/** Reads a chosen key file. The text goes to `restoreKey` and nowhere else. */
export function RestoreKey({ onText, children }: { onText: (text: string) => void; children: ReactNode }) {
  const read = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (file) void file.text().then(onText);
  };
  const [pasted, setPasted] = useState<string | null>(null);
  const choose = (
    <label className="cursor-pointer text-xs text-slate-400 underline focus-within:text-slate-200">
      {children}
      <input type="file" accept=".json,application/json" className="sr-only" onChange={read} data-testid="restore-key" />
    </label>
  );
  if (!isTelegramMiniApp()) return choose;
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-3">
        {choose}
        <button type="button" className="text-xs text-slate-400 underline" onClick={() => setPasted((p) => (p === null ? "" : null))}>
          Paste the text of my key
        </button>
      </div>
      {pasted !== null && (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            onText(pasted);
          }}
        >
          <textarea value={pasted} onChange={(e) => setPasted(e.target.value)} rows={4} aria-label="The text of your key" autoComplete="off" spellCheck={false} className={`${FIELD} mono-tabular text-xs`} data-testid="restore-key-text" />
          <button type="submit" disabled={!pasted.trim()} className={BUTTON}>
            Bring my wallets back
          </button>
        </form>
      )}
    </div>
  );
}

/** Telegram does not promise to save a file that a page has made, so there the same key is also given as text. */
function KeyAsText({ owner }: { owner: Owner }) {
  const [copied, setCopied] = useState<boolean | null>(null);
  return (
    <div className="space-y-2">
      <p className="text-xs leading-relaxed text-slate-400">Telegram may not save the file. Copy the key as text as well and keep it where only you can read it.</p>
      <button type="button" className={BUTTON} onClick={() => void copyText(keyText(owner)).then(setCopied)}>
        Copy my key as text
      </button>
      {copied !== null && <p className="text-xs text-slate-300">{copied ? "Copied. Paste it somewhere safe before you leave." : "Select this text and copy it:"}</p>}
      {copied === false && <textarea readOnly value={keyText(owner)} rows={6} onFocus={(e) => e.target.select()} aria-label="The text of your key" className={`${FIELD} mono-tabular text-xs`} data-testid="key-text" />}
    </div>
  );
}

/** Everything the owner's key can do with the wallets it opened. */
export function OwnVaultCard({
  owner,
  vault,
  mode,
  supplier = null,
  seller = null,
  withSwitch = true,
}: {
  owner: Owner;
  vault: OwnVault;
  mode: UiMode;
  supplier?: string | null;
  seller?: { name: string; payTo: string } | null;
  /** False where the switch already stands above this card. */
  withSwitch?: boolean;
}) {
  const plain = mode === "plain";
  const { busy, error, params } = useOwnVault();
  const [leaving, setLeaving] = useState(false);
  const [perTx, setPerTx] = useState(String(vault.perTxUsd));
  const [daily, setDaily] = useState(String(vault.dailyUsd));
  const changed = Number(plainDecimal(perTx)) !== vault.perTxUsd || Number(plainDecimal(daily)) !== vault.dailyUsd;
  const state = owner.killSwitch.frozen ? "STOPPED" : vault.frozen ? "FROZEN" : "ACTIVE";

  useEffect(() => {
    void refreshVault();
  }, [vault.contractId]);
  useEffect(() => {
    setPerTx(String(vault.perTxUsd));
    setDaily(String(vault.dailyUsd));
  }, [vault.contractId, vault.perTxUsd, vault.dailyUsd]);

  const figure = (bucket: "agent_hot" | "cold_pq" | "tax_reserve") => ({
    value: `${formatXlm(vault.buckets?.[bucket], 2)} XLM`,
    more: `${formatXlm(vault.usdcBuckets?.[bucket], 3)} USDC`,
  });

  return (
    <div className="space-y-4 rounded-xl border border-slate-700 bg-[#090C12] p-4" data-testid="own-vault">
      {withSwitch && <KillSwitch owner={owner} plain={plain} />}
      <Wallets owner={owner} vault={vault} />
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="text-sm font-semibold text-[#F4F1EA]">Your wallet</span>
        <a className="mono-tabular text-xs text-[#F59E0B] underline" href={contractUrl(vault.contractId)} target="_blank" rel="noreferrer">
          {shortHash(vault.contractId, 6, 4)}
        </a>
        <span
          data-testid="own-vault-state"
          className={`rounded-md px-2 py-0.5 text-xs font-bold ${state === "ACTIVE" ? "bg-[#10B981]/15 text-[#10B981]" : "bg-[#EF4444]/15 text-[#EF4444]"}`}
        >
          {state}
        </span>
        {state !== "STOPPED" && <button
          type="button"
          disabled={busy !== null}
          onClick={() => void freezeWallet(!vault.frozen)}
          className="ml-auto text-xs text-slate-400 underline disabled:opacity-50"
          data-testid="own-freeze"
        >
          {busy === "freeze" || busy === "unfreeze" ? "Signing..." : vault.frozen ? "Unfreeze only this wallet" : "Freeze only this wallet"}
        </button>}
      </div>
      <dl className="grid grid-cols-3 gap-3">
        <Figure {...figure("agent_hot")} label={plain ? "the agent can spend" : "AgentHot"} />
        <Figure {...figure("cold_pq")} label={plain ? "savings, only your key" : "ColdPq, guardian only"} />
        <Figure {...figure("tax_reserve")} label={plain ? "locked for a day" : "TaxReserve, 1-day timelock"} />
      </dl>
      <Split vault={vault} />
      <form
        className="grid grid-cols-2 items-end gap-3 sm:grid-cols-[1fr_1fr_auto]"
        onSubmit={(e) => {
          e.preventDefault();
          void changeRules({ perTxUsd: Number(plainDecimal(perTx)), dailyUsd: Number(plainDecimal(daily)) });
        }}
      >
        <label className="text-xs text-slate-400">
          Limit per payment, $
          <input className={FIELD} inputMode="decimal" value={perTx} onChange={(e) => setPerTx(e.target.value)} data-testid="own-limit-tx" />
        </label>
        <label className="text-xs text-slate-400">
          Limit per 24 hours, $
          <input className={FIELD} inputMode="decimal" value={daily} onChange={(e) => setDaily(e.target.value)} data-testid="own-limit-day" />
        </label>
        <button type="submit" disabled={busy !== null || !changed} className={`${BUTTON} col-span-2 sm:col-span-1`}>
          {busy === "set_limits" ? "Signing..." : "Sign new limits"}
        </button>
      </form>
      {error && (
        // The buttons of this card are spread over more than one phone screen, so the message comes to the reader.
        <p key={error} ref={(el) => el?.scrollIntoView?.({ block: "nearest" })} className="scroll-m-6 text-sm text-[#EF4444]" role="alert">
          {error}
        </p>
      )}
      <ConnectAgent vault={vault} mode={mode} />
      <Payees vault={vault} supplier={supplier} seller={seller} />
      {params?.hiddenLimitsId && <HideRules vault={vault} />}
      <AddMoney vault={vault} />
      <Withdraw key={vault.contractId} vault={vault} sponsor={params?.deployer ?? null} />
      <ul className="space-y-1 border-t border-slate-800 pt-3 text-xs text-slate-400" data-testid="own-vault-log">
        {owner.log.slice(0, plain ? 3 : 12).map((t) => (
          <li key={t.txHash}>
            {t.label}{" "}
            <a className="mono-tabular text-slate-300 underline" href={t.explorerUrl} target="_blank" rel="noreferrer">
              {shortHash(t.txHash, 6, 4)}
            </a>
          </li>
        ))}
      </ul>
      <div className="space-y-2">
        <p className="text-xs leading-relaxed text-slate-400">
          {plain
            ? "Your key is quantum-safe and stays in this browser. Every button above signs with it, and the contract checks the signature on Stellar."
            : `ML-DSA-65 guardian ${shortHash(owner.pkHashHex, 8, 6)}, next nonce ${vault.nonce}. Orders are signed here (3,309-byte signature) and checked by the contract; the API only pays the fee.`}{" "}
          Keep a copy: without the key nobody can take the savings out.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" onClick={() => downloadKey(owner)} className={BUTTON}>
            Download my key
          </button>
          <button
            type="button"
            className="text-xs text-slate-400 underline"
            onClick={() => (leaving ? forgetOwner() : setLeaving(true))}
          >
            {leaving ? "Yes, remove my key and wallets. I have the copy" : "Remove from this browser"}
          </button>
        </div>
        {isTelegramMiniApp() && <KeyAsText owner={owner} />}
      </div>
    </div>
  );
}

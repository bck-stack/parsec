import { type FormEvent, useEffect, useState } from "react";
import { type AddressView, type SmartAccountView, STELLAR_PUBLIC, STELLAR_TESTNET, readAccount, readContract } from "@parsec/sdk/browser";
import { shortHash } from "../format.js";
import type { ParsecState } from "../types.js";
import { writeUrl } from "../view.js";

type Net = "testnet" | "public";
const PASSPHRASE = "Test SDF Network ; September 2015";
const ADDRESS = /^[GC][A-Z2-7]{55}$/;

const money = (list: Array<{ code: string; amount: number }>) =>
  list.length === 0 ? "nothing" : list.slice(0, 4).map((b) => `${b.amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${b.code}`).join(", ") + (list.length > 4 ? ` and ${list.length - 4} more` : "");
const usd = (n: number) => `$${n.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

interface Verdict {
  tone: "bad" | "good" | "neutral";
  title: string;
  lines: string[];
}

/** Rule 0 is the owner's, so the answer is about the rules after it; an account with one rule has one key for everything. */
function smartAccountVerdict(v: SmartAccountView): Verdict {
  const agents = v.rules.length > 1 ? v.rules.slice(1) : v.rules;
  const open = agents.find((r) => r.open);
  const held = `It holds ${money(v.balances)}.`;
  if (open && open.signers.length === 1) {
    return {
      tone: "bad",
      title: "Everything",
      lines: [`Whoever has the key of its rule "${open.name}" takes ${v.balances.length > 0 ? `all of it: ${money(v.balances)}` : "whatever comes in; it holds nothing now"}. That rule has no limit, no list of payees and no way to stop it.`, "This account can take limits, because it is built with OpenZeppelin's library."],
    };
  }
  if (open) return { tone: "good", title: "One key is not enough", lines: [`Its rule "${open.name}" asks for ${open.signers.length} signatures together.`, held] };
  const limited = agents.find((r) => r.limits);
  if (!limited?.limits || agents.some((r) => !r.limits && r.scope !== "other")) return { tone: "neutral", title: "Its own policies decide", lines: ["Contracts that this page does not know look at each payment.", held] };
  const { perPaymentUsd, perDayUsd, spentTodayUsd, payees } = limited.limits;
  const card = limited.stopCard ? "A stop card ends its payments at once." : "";
  if (perPaymentUsd === null || perDayUsd === null || payees === null) return { tone: "good", title: "Its owner hides that", lines: ["Parsec's limits hold for its agent. They and the payees are not on the ledger.", held] };
  return {
    tone: "good",
    title: `${usd(Math.max(0, perDayUsd - spentTodayUsd))} today`,
    lines: [`At most ${usd(perPaymentUsd)} per payment and ${usd(perDayUsd)} in 24 hours, and only to ${payees.length === 1 ? "one approved address" : `${payees.length} approved addresses`}. ${card}`.trim(), held],
  };
}

/** The answer in words. `xlmUsd` turns what a wallet holds for its agents into dollars. */
export function verdictOf(v: AddressView, xlmUsd: number | null = null): Verdict {
  if (v.kind === "missing") return { tone: "neutral", title: "Nothing here", lines: ["This network has no account or contract under that address."] };
  if (v.kind === "other_contract") return { tone: "neutral", title: "Not an account I can read", lines: ["The code of that contract decides what a key may do, and this page cannot read that out of it."] };
  if (v.kind === "account") {
    const strong = v.keys.filter((k) => k.canPay && k.kind !== "preauthorized");
    if (strong.length === 0) {
      return v.keys.some((k) => k.weight > 0 && k.kind !== "preauthorized")
        ? { tone: "good", title: "One key is not enough", lines: [`Several of its ${v.keys.length} keys have to sign together. Whoever steals one of them takes nothing.`, `It holds ${money(v.balances)}.`] }
        : { tone: "neutral", title: "No key can pay from it", lines: ["Its owner took every key away."] };
    }
    return {
      tone: "bad",
      title: "Everything",
      lines: [
        `${strong.length === 1 ? "Whoever has its key" : `Whoever has any one of ${strong.length} keys`} takes all of it, in one transaction: ${money(v.balances)}.`,
        `There is no limit per payment, no list of payees and no way to stop it.${strong.some((k) => k.canTakeOver) ? " The same key can lock the owner out." : ""}`,
      ],
    };
  }
  if (v.kind === "smart_account") return smartAccountVerdict(v);
  const safe = `Out of reach of every agent key: ${money(v.outOfReach)}.`;
  if (v.stopped) return { tone: "good", title: "Nothing", lines: ["This wallet is stopped. No agent key can pay.", safe] };
  if (!v.agent) return { tone: "good", title: "No more than its limits", lines: [`Agents may touch ${money(v.agentBalance)} at most. Enter an agent's key to see its own limits.`, safe] };
  if (v.agent.revoked) return { tone: "good", title: "Nothing", lines: ["The owner has ended this key.", safe] };
  if (v.agent.hidden) return { tone: "good", title: "Its owner hides that", lines: ["The limits and the payees are not on the ledger. Each payment comes with a proof that it is within them.", safe] };
  const left = Math.max(0, v.agent.perDayUsd - v.agent.spentTodayUsd);
  const held = xlmUsd === null ? Infinity : v.agentBalance.reduce((sum, b) => sum + b.amount * (b.code === "XLM" ? xlmUsd : 1), 0);
  return {
    tone: "good",
    title: `${usd(Math.min(left, held))} today`,
    lines: [
      ...(held < left ? [`That is all it holds for its agents: ${money(v.agentBalance)}.`] : []),
      `At most ${usd(v.agent.perPaymentUsd)} per payment and ${usd(v.agent.perDayUsd)} in 24 hours, and only to ${v.agent.payees === 1 ? "one approved address" : `${v.agent.payees} approved addresses`}.`,
      safe,
    ],
  };
}

const TONE = { bad: "text-[#EF4444]", good: "text-[#10B981]", neutral: "text-slate-200" } as const;
const FIELD = "mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2.5 text-sm text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none";

/** `/?view=address`: what one stolen key could take from any address. The browser asks public Stellar servers. */
export function AddressCheck({ state, onBack, onProtect }: { state: ParsecState | null; onBack: () => void; onProtect?: (accountId: string | null) => void }) {
  const [address, setAddress] = useState(() => new URLSearchParams(window.location.search).get("address") ?? "");
  const [agent, setAgent] = useState(() => new URLSearchParams(window.location.search).get("agent") ?? "");
  const [net, setNet] = useState<Net>("testnet");
  const [seen, setSeen] = useState<{
    address: string;
    net: Net;
    view: AddressView;
    warning?: { showWarning: boolean; isDemoAddress: boolean; message: string | null } | null;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const ask = async (target: string, key: string, on: Net) => {
    setError(null);
    setSeen(null);
    if (!ADDRESS.test(target)) return setError("An address on Stellar starts with G or C and has 56 characters.");
    if (key && !ADDRESS.test(key)) return setError("The agent's key starts with G and has 56 characters.");
    if (target.startsWith("C") && on === "public") return setError("Parsec wallets are on Testnet. On the public network this page reads accounts, which start with G.");
    if (target.startsWith("C") && !state?.wasmHashes) return setError("Still loading the list of Parsec's contracts. Try again in a moment.");
    setBusy(true);
    try {
      const warningPromise =
        on === "testnet"
          ? fetch(`/api/warnings/${encodeURIComponent(target)}`)
              .then((r) => (r.ok ? r.json() : null))
              .catch(() => null)
          : Promise.resolve(null);
      const view = target.startsWith("G")
        ? await readAccount(target, on === "public" ? STELLAR_PUBLIC.horizonUrl : STELLAR_TESTNET.horizonUrl)
        : await readContract(
            target,
            {
              rpcUrl: STELLAR_TESTNET.rpcUrl,
              networkPassphrase: PASSPHRASE,
              treasuryWasmHash: state!.wasmHashes!.treasury,
              fleetManagerId: state!.contracts.fleetManagerId,
              tokens: [{ code: "XLM", contractId: state!.contracts.xlmSacId }, { code: "USDC", contractId: state!.contracts.usdcSacId }],
              usdPolicyId: state!.contracts.usdPolicyId,
              stopCardId: state!.contracts.stopCardId,
            },
            key || undefined
          );
      const warning = (await warningPromise) as { showWarning: boolean; isDemoAddress: boolean; message: string | null } | null;
      setSeen({ address: target, net: on, view, warning });
    } catch (e) {
      setError(e instanceof Error ? e.message : "Stellar's server gave no answer");
    } finally {
      setBusy(false);
    }
  };

  // An address in the link is asked about at once; a wallet waits for the list of contracts.
  const [linked, setLinked] = useState(address);
  useEffect(() => {
    if (!linked || (linked.startsWith("C") && !state?.wasmHashes)) return;
    setLinked("");
    void ask(linked, agent, "testnet");
  }, [linked, state]);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    writeUrl({ address: address || null, agent: agent || null }, false);
    void ask(address, agent, net);
  };
  const example = (to: string, key = "") => {
    setAddress(to);
    setAgent(key);
    setNet("testnet");
    void ask(to, key, "testnet");
  };
  const verdict = seen && verdictOf(seen.view, state?.priceGuard?.priceUsd ?? null);
  const wallet = state?.fleetAgents?.[0];

  return (
    <div className="space-y-5" data-testid="address-check">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-balance text-2xl font-semibold sm:text-3xl">What could one stolen key take?</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-base">Enter an address. Your browser reads the answer from public Stellar servers. Nothing is signed and nothing is sent.</p>
        </div>
        <button type="button" onClick={onBack} className="text-sm font-medium text-[#F59E0B] underline">
          Back to the agents
        </button>
      </div>

      <form onSubmit={submit} className="space-y-4 rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6">
        <label className="block text-sm text-slate-300">
          Address
          <input className={FIELD} value={address} onChange={(e) => setAddress(e.target.value.trim())} placeholder="G... or C..." spellCheck={false} data-testid="address-input" />
        </label>
        {address.startsWith("C") && (
          <label className="block text-sm text-slate-300">
            Key of one of its agents (optional)
            <input className={FIELD} value={agent} onChange={(e) => setAgent(e.target.value.trim())} placeholder="G..." spellCheck={false} />
          </label>
        )}
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={busy} className="rounded-xl bg-[#F59E0B] px-5 py-2.5 text-sm font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-50">
            {busy ? "Reading..." : "Look it up"}
          </button>
          <select aria-label="Network" value={net} onChange={(e) => setNet(e.target.value as Net)} className="rounded-lg border border-slate-700 bg-[#111622] px-3 py-2.5 text-sm text-slate-200">
            <option value="testnet">Testnet</option>
            <option value="public">Public network (reading only)</option>
          </select>
        </div>
        {state && (
          <p className="text-sm text-slate-400">
            Try{" "}
            {wallet && (
              <>
                <button type="button" className="text-[#F59E0B] underline" onClick={() => example(wallet.vaultId, wallet.agent)} data-testid="example-wallet">
                  an agent's Parsec wallet
                </button>{" "}
                or{" "}
              </>
            )}
            <button type="button" className="text-[#F59E0B] underline" onClick={() => example(state.merchantPublicKey ?? state.sponsorPublicKey ?? "")} data-testid="example-account">
              an ordinary account
            </button>
            .
          </p>
        )}
        {error && (
          <p role="alert" className="text-sm text-[#F87171]">
            {error}
          </p>
        )}
      </form>

      {seen && verdict && (
        <section aria-live="polite" className="rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6" data-testid="address-verdict">
          <p className={`text-3xl font-semibold leading-tight sm:text-4xl ${TONE[verdict.tone]}`}>{verdict.title}</p>
          <div className="mt-3 max-w-2xl space-y-2 text-sm leading-relaxed text-slate-300 sm:text-base">
            {verdict.lines.map((l) => (
              <p key={l}>{l}</p>
            ))}
          </div>
          {seen.warning && (seen.warning.showWarning || seen.warning.isDemoAddress) && seen.warning.message && (
            <p
              className="mt-3 rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200"
              data-testid="address-propagating-warning"
            >
              {seen.warning.message}
            </p>
          )}
          {seen.view.kind === "account" && (
            <ul className="mt-4 divide-y divide-slate-800/70 text-sm">
              {seen.view.keys.map((k) => (
                <li key={k.key} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 py-2">
                  <span className="mono-tabular text-slate-200">{shortHash(k.key, 8, 6)}</span>
                  <span className="text-slate-400">{k.canTakeOver ? "pays alone, and can change who signs" : k.canPay ? "pays alone" : "needs the others"}</span>
                </li>
              ))}
            </ul>
          )}
          {onProtect && (seen.view.kind === "account" || seen.view.kind === "smart_account") && verdict.tone === "bad" && (
            <div className="mt-5 space-y-2">
              {seen.view.kind === "account" && <p className="max-w-2xl text-sm text-slate-300">An account that starts with G cannot take limits. A smart account can, and your agent's money can move into one.</p>}
              <button type="button" onClick={() => onProtect(seen.net === "testnet" && seen.view.kind === "smart_account" ? seen.address : null)} data-testid="open-protect" className="rounded-xl bg-[#F59E0B] px-5 py-2.5 text-sm font-semibold text-[#090C12] hover:bg-[#F59E0B]/90">
                {seen.view.kind === "account" ? "See an account with limits" : "Put limits on this account"}
              </button>
            </div>
          )}
          <a
            className="mt-4 inline-block text-sm text-[#F59E0B] underline"
            href={`https://stellar.expert/explorer/${seen.net}/${seen.address.startsWith("C") ? "contract" : "account"}/${seen.address}`}
            target="_blank"
            rel="noreferrer"
          >
            {shortHash(seen.address, 6, 6)} on Stellar Expert
          </a>
        </section>
      )}
    </div>
  );
}

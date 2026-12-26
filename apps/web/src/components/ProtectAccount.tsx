import { type FormEvent, type ReactNode, useEffect, useState } from "react";
import { type AccountSigner, type AddressView, type SmartAccountView, STELLAR_TESTNET, readContract, sameSigner } from "@parsec/sdk/browser";
import { contractUrl, copyText, shortHash } from "../format.js";
import {
  AGENT_RULE,
  type Limits,
  type Mark,
  type Owner,
  type ProtectConfig,
  type SavedTrial,
  addLimitedAgent,
  attachLimits,
  changeLimits,
  loadConfig,
  openTrial,
  payAsAgent,
  reopen,
  saveTrial,
  savedTrial,
  trialOwner,
} from "../protect.js";
import { signWithWallet } from "../stellarWallet.js";
import { readCard, stopWithCard } from "../stopCard.js";
import type { ParsecState } from "../types.js";
import { PaperCard } from "./StopCard.js";
import { ErrorNote } from "./ui.js";
import { plainDecimal } from "../format";

const CARD = "rounded-2xl border border-slate-800 bg-[#0D111A] p-5 sm:p-6";
const FIELD = "mono-tabular mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2.5 text-sm text-[#F4F1EA] focus:border-[#F59E0B] focus:outline-none";
const PRIMARY = "rounded-xl bg-[#F59E0B] px-5 py-2.5 text-sm font-semibold text-[#090C12] hover:bg-[#F59E0B]/90 disabled:opacity-50";
const SECONDARY = "rounded-xl border border-slate-600 px-4 py-2.5 text-sm font-semibold text-slate-100 hover:border-slate-400 disabled:opacity-50";
const ADDRESS = /^[GC][A-Z2-7]{55}$/;

/** What the agent pays a stranger, before and after. */
const TO_STRANGER_XLM = 500;
const TO_SHOP_XLM = 1;
const FIRST_LIMITS = { perPaymentUsd: 0.5, perDayUsd: 5 };

/** Why a policy said no, for somebody who has never read a contract. */
const REASON: Record<string, string> = {
  "UsdPolicyError::RecipientNotAllowed": "That address is not on the list of payees. Nothing left the account.",
  "UsdPolicyError::PerPaymentCapExceeded": "That is more than one payment may be. Nothing left the account.",
  "UsdPolicyError::DailyCapExceeded": "That is more than the agent may still spend today. Nothing left the account.",
  "UsdPolicyError::NoPrice": "The price sources did not agree, so nobody could say what it is worth. Try again in a minute.",
  "CardError::Stopped": "The stop card was used. The agent pays nobody until the owner opens the account again.",
};

const MARK = { PAID: "bg-[#10B981]/15 text-[#10B981]", REFUSED: "bg-[#EF4444]/15 text-[#EF4444]", DONE: "bg-slate-700/40 text-slate-200" } as const;

function Marked({ mark }: { mark: Mark }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-slate-300">
      <span className={`rounded-md px-2.5 py-1 text-base font-bold ${MARK[mark.verdict]}`}>{mark.verdict}</span>
      <span className="min-w-0 flex-1 basis-52">
        {mark.text}{" "}
        {mark.url && (
          <a className="whitespace-nowrap text-[#F59E0B] underline" href={mark.url} target="_blank" rel="noreferrer">
            See it on Stellar
          </a>
        )}
      </span>
    </div>
  );
}

/** One half of the comparison, large enough to read from across a room. */
function Outcome({ mark, testId }: { mark: Mark; testId: string }) {
  return (
    <div data-testid={testId}>
      <p className={`text-5xl font-bold tracking-tight sm:text-6xl ${mark.verdict === "PAID" ? "text-[#10B981]" : "text-[#EF4444]"}`}>{mark.verdict}</p>
      <p className="mt-3 text-base font-semibold text-slate-100">{TO_STRANGER_XLM} XLM to a stranger</p>
      <p className="mt-1 text-sm text-slate-300">
        {mark.text}{" "}
        {mark.url && (
          <a className="whitespace-nowrap text-[#F59E0B] underline" href={mark.url} target="_blank" rel="noreferrer">
            See it on Stellar
          </a>
        )}
      </p>
    </div>
  );
}

const messageOf = (e: unknown, otherwise: string) => (e instanceof Error ? e.message : otherwise);

function LimitsForm({ payee, submit, busy, onSubmit }: { payee: string; submit: string; busy: boolean; onSubmit: (l: Limits) => void }) {
  const [perPayment, setPerPayment] = useState(String(FIRST_LIMITS.perPaymentUsd));
  const [perDay, setPerDay] = useState(String(FIRST_LIMITS.perDayUsd));
  const [to, setTo] = useState(payee);
  const [error, setError] = useState<string | null>(null);
  const send = (e: FormEvent) => {
    e.preventDefault();
    const [a, b] = [Number(plainDecimal(perPayment)), Number(plainDecimal(perDay))];
    if (!(a > 0) || !(b > 0)) return setError("Both limits have to be above $0.");
    if (a > b) return setError("One payment cannot be more than the whole day.");
    if (!ADDRESS.test(to)) return setError("The payee is an address that starts with G or C.");
    setError(null);
    onSubmit({ perPaymentUsd: a, perDayUsd: b, payees: [to] });
  };
  return (
    <form onSubmit={send} className="space-y-4" data-testid="limits-form">
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block text-sm text-slate-300">
          Dollars per payment
          <input className={FIELD} inputMode="decimal" value={perPayment} onChange={(e) => setPerPayment(e.target.value)} />
        </label>
        <label className="block text-sm text-slate-300">
          Dollars in 24 hours
          <input className={FIELD} inputMode="decimal" value={perDay} onChange={(e) => setPerDay(e.target.value)} />
        </label>
      </div>
      <label className="block text-sm text-slate-300">
        The one address it may pay
        <input className={FIELD} value={to} onChange={(e) => setTo(e.target.value.trim())} spellCheck={false} />
      </label>
      <ErrorNote message={error} />
      <button type="submit" disabled={busy} className={PRIMARY} data-testid="attach-limits">
        {busy ? "Signing and sending..." : submit}
      </button>
    </form>
  );
}

const Step = ({ title, children, testId }: { title: string; children: ReactNode; testId?: string }) => (
  <section className={`${CARD} space-y-4`} data-testid={testId}>
    <h2 className="text-lg font-semibold sm:text-xl">{title}</h2>
    {children}
  </section>
);

/** An account from OpenZeppelin's own code whose keys are in this browser: the same payment before and after. */
function TrialAccount({ config, saved, opened, onChange, onLeave }: { config: ProtectConfig; saved: SavedTrial; opened: string | null; onChange: (t: SavedTrial) => void; onLeave: () => void }) {
  const { trial, limits, cardSecretHex, stopped, before, after } = saved;
  const [log, setLog] = useState<Mark[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cardOpen, setCardOpen] = useState(false);
  const owner = trialOwner(config, trial);

  const act = async (name: string, job: () => Promise<void>) => {
    setBusy(name);
    setError(null);
    try {
      await job();
    } catch (e) {
      setError(messageOf(e, "That did not go through"));
    } finally {
      setBusy(null);
    }
  };
  const pay = async (to: string, xlm: number, limited: boolean, text: string): Promise<Mark> => {
    const done = await payAsAgent(config, trial, { to, xlm, limited });
    if (done.status === "done") return { verdict: "PAID", text, url: done.explorerUrl };
    return { verdict: "REFUSED", text: REASON[done.refusal?.qualifiedName ?? ""] ?? done.error, url: done.explorerUrl };
  };
  const add = (m: Mark) => setLog((l) => [m, ...l]);
  const stranger = config.stranger!;

  return (
    <div className="space-y-5" data-testid="trial">
      <p className="text-sm text-slate-300">
        Your trial account{" "}
        <a className="mono-tabular text-[#F59E0B] underline" href={contractUrl(trial.accountId)} target="_blank" rel="noreferrer">
          {shortHash(trial.accountId, 6, 6)}
        </a>{" "}
        runs OpenZeppelin's example code, with nothing of Parsec in it. The owner's key and the agent's key are in this browser.{" "}
        {opened && (
          <a className="whitespace-nowrap text-[#F59E0B] underline" href={opened} target="_blank" rel="noreferrer">
            See how it was opened
          </a>
        )}
      </p>

      <div className="grid gap-5 lg:grid-cols-2">
        <Step title="1. As it is today" testId="step-before">
          {before ? (
            <Outcome mark={before} testId="before" />
          ) : (
            <>
              <p className="text-sm leading-relaxed text-slate-300">Its agent has been talked into paying a stranger. Nothing in the account objects.</p>
              <button type="button" disabled={busy !== null} className={PRIMARY} data-testid="pay-before" onClick={() => void act("before", async () => onChange({ ...saved, before: await pay(stranger, TO_STRANGER_XLM, false, "Nothing in the account objected.") }))}>
                {busy === "before" ? "The agent signs..." : `Let it pay the stranger ${TO_STRANGER_XLM} XLM`}
              </button>
            </>
          )}
        </Step>

        <Step title={limits ? "2. With limits" : "2. Put limits on it"} testId="step-limits">
          {limits ? (
            <>
              {after && <Outcome mark={after} testId="after" />}
              <p className="text-sm leading-relaxed text-slate-300">
                At most ${limits.perPaymentUsd.toFixed(2)} per payment and ${limits.perDayUsd.toFixed(2)} in 24 hours, only to {shortHash(limits.payees[0], 6, 4)}. The money did not move, and the agent has the same key.
              </p>
              {!after && (
                <button type="button" disabled={busy !== null} className={PRIMARY} data-testid="pay-after" onClick={() => void act("after", async () => onChange({ ...saved, after: await pay(stranger, TO_STRANGER_XLM, true, "Nothing in the account objected.") }))}>
                  {busy === "after" ? "The agent signs..." : `The same ${TO_STRANGER_XLM} XLM to the same stranger`}
                </button>
              )}
            </>
          ) : before ? (
            <LimitsForm
              payee={config.payee ?? ""}
              submit="Add the limits and a stop card"
              busy={busy !== null}
              onSubmit={(l) =>
                void act("limits", async () => {
                  const done = await attachLimits(config, trial.accountId, owner, AGENT_RULE, l);
                  onChange({ ...saved, limits: l, cardSecretHex: done.cardSecretHex, stopped: false });
                  add({ verdict: "DONE", text: "Limits and stop card added, in one transaction.", url: done.explorerUrl });
                })
              }
            />
          ) : (
            <p className="text-sm text-slate-400">First see what the agent can do without them.</p>
          )}
        </Step>
      </div>
      <ErrorNote message={error} />

      {after && limits && (
        <Step title="The agent still works, until you say stop" testId="step-after">
          <div className="flex flex-wrap gap-3">
            <button type="button" disabled={busy !== null} className={SECONDARY} data-testid="pay-shop" onClick={() => void act("shop", async () => add(await pay(limits.payees[0]!, TO_SHOP_XLM, true, `${TO_SHOP_XLM} XLM went to the address on the list.`)))}>
              {busy === "shop" ? "Paying..." : `Pay ${TO_SHOP_XLM} XLM to the address on the list`}
            </button>
            {stopped ? (
              <button
                type="button"
                disabled={busy !== null}
                className={PRIMARY}
                data-testid="reopen"
                onClick={() =>
                  void act("reopen", async () => {
                    const done = await reopen(config, trial.accountId, owner);
                    onChange({ ...saved, cardSecretHex: done.cardSecretHex, stopped: false });
                    add({ verdict: "DONE", text: "The owner opened the account again, with a new card.", url: done.explorerUrl });
                  })
                }
              >
                {busy === "reopen" ? "Opening..." : "Open again, as the owner"}
              </button>
            ) : (
              <button
                type="button"
                disabled={busy !== null || !cardSecretHex}
                className="rounded-xl bg-[#B91C1C] px-5 py-2.5 text-sm font-semibold text-white hover:bg-[#DC2626] disabled:opacity-50"
                data-testid="stop"
                onClick={() =>
                  void act("stop", async () => {
                    const done = await stopWithCard(trial.accountId, cardSecretHex!);
                    onChange({ ...saved, stopped: true });
                    add({ verdict: "DONE", text: "The stop card was used. Now let the agent try to pay.", url: done.explorerUrl ?? null });
                  })
                }
              >
                {busy === "stop" ? "Stopping..." : "Stop the agent"}
              </button>
            )}
            {cardSecretHex && !stopped && (
              <button type="button" className={SECONDARY} aria-expanded={cardOpen} onClick={() => setCardOpen(!cardOpen)}>
                {cardOpen ? "Hide the stop card" : "The stop card on paper"}
              </button>
            )}
          </div>
          {cardOpen && cardSecretHex && !stopped && <PaperCard owner={trial.accountId} secretHex={cardSecretHex} stopCardId={config.stopCardId} />}
        </Step>
      )}

      {log.length > 0 && (
        <ul aria-live="polite" className="space-y-3" data-testid="trial-log">
          {log.map((m, i) => (
            <li key={log.length - i} className="rounded-xl border border-slate-800 bg-[#090C12] p-3">
              <Marked mark={m} />
            </li>
          ))}
        </ul>
      )}
      <button type="button" className="text-sm font-medium text-[#F59E0B] underline" onClick={onLeave} disabled={busy !== null}>
        Leave this trial account
      </button>
    </div>
  );
}

const signerName = (s: AccountSigner) => (s.kind === "address" ? shortHash(s.address, 6, 4) : `a key, ${s.publicKeyHex.slice(0, 8)}...`);

const SDK_LINES = `import { accountCallToSign, addPolicyCall, cardPolicyParams, usdTermsScVal } from "@parsec/sdk";
// The two policies, with your limits and the hash of your stop card
const calls = [
  addPolicyCall(account, agentRule, [usdPolicyId, usdTermsScVal(limits)]),
  addPolicyCall(account, agentRule, [stopCardId, cardPolicyParams(cardHash)]),
];
// What the owner's key signs for each of them, under the owner's rule
const asked = accountCallToSign({ networkPassphrase, accountId: account, ruleId: ownerRule, signers: [owner], call: calls[0], validUntilLedger });`;

/** An account the visitor has already: its rules as they are, and limits signed by its owner's wallet. */
function OwnAccount({ config, accountId, state }: { config: ProtectConfig; accountId: string; state: ParsecState | null }) {
  const [view, setView] = useState<SmartAccountView | null>(null);
  const [other, setOther] = useState<Exclude<AddressView["kind"], "smart_account"> | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [target, setTarget] = useState<number | "new" | null>(null);
  const [done, setDone] = useState<{ mark: Mark; cardSecretHex: string | null; agentSecret: string | null } | null>(null);
  const [copied, setCopied] = useState(false);
  const [stopped, setStopped] = useState(false);
  const wallets = state?.wasmHashes;

  const load = async () => {
    const seen = await readContract(accountId, {
      ...STELLAR_TESTNET,
      treasuryWasmHash: wallets?.treasury ?? "",
      fleetManagerId: state?.contracts.fleetManagerId ?? "",
      tokens: config.tokens,
      usdPolicyId: config.usdPolicyId,
      stopCardId: config.stopCardId,
    });
    if (seen.kind !== "smart_account") return setOther(seen.kind);
    setStopped(seen.rules.some((r) => r.stopCard) && (await readCard(accountId)).card?.stoppedAt != null);
    setView(seen);
  };
  useEffect(() => {
    if (state) void load().catch((e) => setError(messageOf(e, "Stellar's server gave no answer")));
  }, [accountId, state !== null]);

  if (error && !view) return <ErrorNote message={error} />;
  if (other) {
    const text = { wallet: "That is a Parsec wallet. It has its limits built in.", missing: "Testnet has no contract under that address.", account: "", other_contract: "That contract does not show the rules of OpenZeppelin's smart accounts." }[other];
    return <p className="text-sm text-slate-300">{text}</p>;
  }
  if (!view) return <p className="text-sm text-slate-400">Reading its rules from Stellar...</p>;

  const ownerRule = view.rules.find((r) => r.scope === "anything" && r.open && r.id !== target);
  const byWallet = ownerRule?.signers.length === 1 && ownerRule.signers[0]!.kind === "address" && ownerRule.signers[0]!.address.startsWith("G");
  const owner: Owner | null =
    ownerRule && byWallet
      ? { ruleId: ownerRule.id, signers: ownerRule.signers, sign: (r) => signWithWallet(r.walletPreimageXdr!, (r.signer as { address: string }).address) }
      : null;
  const chosen = typeof target === "number" ? view.rules.find((r) => r.id === target) : undefined;

  const run = async (text: string, job: (o: Owner) => Promise<{ explorerUrl: string; cardSecretHex?: string | null; agentSecret?: string }>) => {
    if (!owner) return;
    setBusy(true);
    setError(null);
    try {
      const { explorerUrl, cardSecretHex = null, agentSecret = null } = await job(owner);
      setDone({ mark: { verdict: "DONE", text, url: explorerUrl }, cardSecretHex, agentSecret });
      setTarget(null);
      await load().catch(() => setError("It went through. Stellar's server did not answer when the page read the rules again: load the page once more to see them."));
    } catch (e) {
      setError(messageOf(e, "That did not go through"));
    } finally {
      setBusy(false);
    }
  };
  const save = (l: Limits) => {
    if (target === "new") return run("The new agent key works within these limits.", (o) => addLimitedAgent(config, accountId, o, l));
    if (target === null) return;
    if (chosen?.limits) return run("The limits are changed.", (o) => changeLimits(config, accountId, o, target, l));
    return run("Limits and stop card added, in one transaction.", (o) => attachLimits(config, accountId, o, target, l));
  };

  return (
    <div className="space-y-5" data-testid="own-account">
      {stopped && (
        <div className="space-y-3 rounded-2xl border border-[#EF4444]/50 bg-[#EF4444]/5 p-5" data-testid="own-stopped">
          <p className="text-sm text-slate-100">Its stop card was used. Agents with limits pay nobody until the owner opens the account again.</p>
          {owner ? (
            <button type="button" disabled={busy} className={PRIMARY} onClick={() => void run("The account is open again, with a new card.", (o) => reopen(config, accountId, o))}>
              {busy ? "Signing and sending..." : "Open again with my wallet"}
            </button>
          ) : (
            <p className="text-sm text-slate-300">Its owner's app does that with reopenCardCall of the SDK.</p>
          )}
        </div>
      )}
      <Step title="Its rules, as Stellar has them">
        <ul className="divide-y divide-slate-800/70 text-sm">
          {view.rules.map((r, i) => {
            const wayRound = r.limits && view.rules.find((o) => o.open && o.signers.some((s) => r.signers.some((mine) => sameSigner(s, mine))));
            return (
            <li key={r.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
              <span className="min-w-0">
                <strong className="font-semibold text-slate-100">{r.name || `Rule ${r.id}`}</strong> <span className="text-slate-400">signed by {r.signers.map(signerName).join(" and ") || "nobody"}</span>
                <span className={`block ${r.limits ? "text-[#10B981]" : r.open && i > 0 ? "text-[#EF4444]" : "text-slate-300"}`}>
                  {r.limits
                    ? r.limits.perPaymentUsd === null
                      ? "Limits that stay off the ledger"
                      : `$${r.limits.perPaymentUsd.toFixed(2)} per payment, $${r.limits.perDayUsd!.toFixed(2)} in 24 hours, ${r.limits.payees!.length} payee${r.limits.payees!.length === 1 ? "" : "s"}${r.stopCard ? ", stop card" : ""}`
                    : r.open
                      ? i === 0 ? "Can do everything, as the owner has to" : "Can pay everything to anyone"
                      : "Has policies that this page does not know"}
                </span>
                {wayRound && <span className="block text-[#EF4444]">The same key also signs for "{wayRound.name}", which has no limits. End that rule, or the limits do not hold.</span>}
              </span>
              {i > 0 && (r.limits?.payees || r.open) && (
                <button type="button" className={SECONDARY} onClick={() => setTarget(r.id)} data-testid={`limit-rule-${r.id}`}>
                  {r.limits ? "Change its limits" : "Put limits on it"}
                </button>
              )}
            </li>
            );
          })}
        </ul>
        <button type="button" className={SECONDARY} onClick={() => setTarget("new")} data-testid="new-agent">
          Give an agent a key with limits
        </button>
      </Step>

      {target !== null && (
        <Step title={target === "new" ? "A new key for an agent" : `Limits for "${chosen?.name}"`}>
          {owner ? (
            <>
              <p className="text-sm text-slate-300">Your wallet signs for the owner, {signerName(ownerRule!.signers[0]!)}. The network fee is paid for you.</p>
              <LimitsForm key={String(target)} payee={chosen?.limits?.payees?.[0] ?? ""} submit="Sign with my wallet" busy={busy} onSubmit={(l) => void save(l)} />
            </>
          ) : (
            <>
              <p className="max-w-3xl text-sm leading-relaxed text-slate-300">
                {ownerRule ? "The owner's key is not in a Stellar wallet but with the app that opened this account, so only that app can sign. It needs these lines, and this site's API pays the fee." : "No rule of this account lets one owner change it alone. The app that opened it can ask everybody who has to sign with these lines."}
              </p>
              <pre className="max-w-full overflow-x-auto rounded-lg border border-slate-800 bg-[#090C12] p-3 text-xs text-slate-200">{SDK_LINES}</pre>
              <button type="button" className={SECONDARY} onClick={() => void copyText(SDK_LINES).then(setCopied)}>
                {copied ? "Copied" : "Copy"}
              </button>
            </>
          )}
        </Step>
      )}
      <ErrorNote message={error} />
      {done && (
        <Step title="Done">
          <Marked mark={done.mark} />
          {done.agentSecret && (
            <p className="text-sm text-slate-300">
              The agent's secret key. It is shown once and kept nowhere: <code className="mono-tabular break-all text-slate-100">{done.agentSecret}</code>
            </p>
          )}
          {done.cardSecretHex && (
            <>
              <p className="text-sm text-slate-300">Print this card or keep its link. It is shown once.</p>
              <PaperCard owner={accountId} secretHex={done.cardSecretHex} stopCardId={config.stopCardId} />
            </>
          )}
        </Step>
      )}
    </div>
  );
}

/** `/?view=protect`: Parsec's limits and stop card on a smart account that Parsec did not make. */
export function ProtectAccount({ state, onBack }: { state: ParsecState | null; onBack: () => void }) {
  const [config, setConfig] = useState<ProtectConfig | null>(null);
  const [saved, setSaved] = useState<SavedTrial | null>(savedTrial);
  const [opened, setOpened] = useState<string | null>(null);
  const linked = new URLSearchParams(window.location.search).get("address") ?? "";
  const [address, setAddress] = useState(linked);
  const [own, setOwn] = useState<string | null>(/^C[A-Z2-7]{55}$/.test(linked) ? linked : null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    loadConfig().then(setConfig, (e) => setError(messageOf(e, "The API did not answer. Reload the page.")));
  }, []);
  const keep = (t: SavedTrial | null) => {
    saveTrial(t);
    setSaved(t);
  };
  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await openTrial(config!);
      setOpened(done.explorerUrl);
      keep({ trial: done.trial, before: null, after: null, limits: null, cardSecretHex: null, stopped: false });
    } catch (e) {
      setError(messageOf(e, "The account was not opened"));
    } finally {
      setBusy(false);
    }
  };
  const lookUp = (e: FormEvent) => {
    e.preventDefault();
    setError(null);
    if (/^G[A-Z2-7]{55}$/.test(address)) return setError("An account that starts with G has one key for everything and cannot take limits. Open a smart account and move the agent's money there.");
    if (!/^C[A-Z2-7]{55}$/.test(address)) return setError("A smart account starts with C and has 56 characters.");
    setOwn(address);
  };

  return (
    <div className="space-y-5" data-testid="protect-account">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
        <div className="min-w-0">
          <h1 className="text-balance text-2xl font-semibold sm:text-3xl">Your agent already has an account? Keep it.</h1>
          <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-300 sm:text-base">
            Parsec adds dollar limits and a stop card to a smart account built with OpenZeppelin's library. Your money stays where it is, and the agent keeps its key.
          </p>
        </div>
        <button type="button" onClick={onBack} className="text-sm font-medium text-[#F59E0B] underline">
          Back to the agents
        </button>
      </div>
      <ErrorNote message={error} />

      {own && config ? (
        <>
          <p className="text-sm text-slate-300">
            <a className="mono-tabular text-[#F59E0B] underline" href={contractUrl(own)} target="_blank" rel="noreferrer">
              {shortHash(own, 8, 6)}
            </a>{" "}
            <button type="button" className="ml-2 text-[#F59E0B] underline" onClick={() => setOwn(null)}>
              Use another account
            </button>
          </p>
          <OwnAccount key={own} config={config} accountId={own} state={state} />
        </>
      ) : saved && config ? (
        <TrialAccount key={saved.trial.accountId} config={config} saved={saved} opened={opened} onChange={keep} onLeave={() => keep(null)} />
      ) : (
        <div className="grid gap-5 lg:grid-cols-2">
          <section className={`${CARD} flex flex-col items-start`}>
            <h2 className="text-lg font-semibold sm:text-xl">See it on a trial account</h2>
            <p className="mb-5 mt-2 text-sm leading-relaxed text-slate-300">Opens an account from OpenZeppelin's example code on Testnet, with test money. Its agent pays a stranger. You add the limits, and it tries again.</p>
            <button type="button" disabled={busy || !config?.canOpen} className={`${PRIMARY} mt-auto`} onClick={() => void start()} data-testid="open-trial">
              {busy ? "Opening it on Stellar..." : "Open a trial account"}
            </button>
          </section>
          <form onSubmit={lookUp} className={`${CARD} flex flex-col items-start`}>
            <h2 className="text-lg font-semibold sm:text-xl">Use the account you have</h2>
            <label className="mb-5 mt-2 block w-full text-sm text-slate-300">
              Its address on Testnet
              <input className={FIELD} value={address} onChange={(e) => setAddress(e.target.value.trim())} placeholder="C..." spellCheck={false} data-testid="own-address" />
            </label>
            <button type="submit" disabled={!config?.enabled} className={`${SECONDARY} mt-auto`} data-testid="own-look-up">
              Read its rules
            </button>
          </form>
        </div>
      )}
    </div>
  );
}

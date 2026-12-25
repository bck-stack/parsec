import qrcode from "qrcode-generator";
import { useEffect, useMemo, useState } from "react";
import { copyText, contractUrl, shortHash } from "../format.js";
import { type CardState, cardHash, newCardSecret, readCard, stopCommand, stopUrl, stopWithCard } from "../stopCard.js";

const BUTTON = "rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-200 hover:border-slate-500 disabled:opacity-50";
const FIELD = "mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-slate-100 focus:border-[#F59E0B] focus:outline-none";
/** How often an open card looks whether somebody has used it. */
const WATCH_MS = 5_000;

/** Inline SVG QR code. No canvas, no request. */
function Qr({ value, label }: { value: string; label: string }) {
  const { path, count } = useMemo(() => {
    const qr = qrcode(0, "M");
    qr.addData(value);
    qr.make();
    const n = qr.getModuleCount();
    let d = "";
    for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + 2},${r + 2}h1v1h-1z`;
    return { path: d, count: n + 4 };
  }, [value]);
  return (
    <svg className="mx-auto block w-full max-w-60" viewBox={`0 0 ${count} ${count}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <rect width={count} height={count} fill="#ffffff" />
      <path d={path} fill="#111827" />
    </svg>
  );
}

/** The card as it leaves the printer. `print-card` is all that `@media print` leaves on the page. */
export function PaperCard({ owner, secretHex, stopCardId }: { owner: string; secretHex: string; stopCardId: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="space-y-3">
      <div className="print-card mx-auto max-w-sm space-y-3 rounded-xl bg-white p-4 text-[#111827]" data-testid="paper-card">
        <p className="rounded-md bg-[#B91C1C] px-3 py-2 text-center text-lg font-bold text-white">STOP CARD</p>
        <Qr value={stopUrl(owner, secretHex)} label="QR code that stops the agents" />
        <p className="text-center text-sm font-semibold">Scan, press the red button, and no agent can pay.</p>
        <p className="text-xs">It works once, for anyone who holds it, without the owner's key. It cannot move money and cannot start anything again.</p>
        <p className="break-all text-[10px] leading-snug text-slate-600">
          Stops {owner}. If the site is gone: <span className="mono-tabular">{stopCommand(stopCardId, owner, secretHex)}</span>
        </p>
      </div>
      <div className="flex flex-wrap justify-center gap-2 print:hidden">
        <button type="button" className={BUTTON} onClick={() => window.print()}>
          Print
        </button>
        <button type="button" className={BUTTON} onClick={() => void copyText(stopUrl(owner, secretHex)).then(setCopied)}>
          {copied ? "Copied" : "Copy its link"}
        </button>
      </div>
    </div>
  );
}

/** Calls `onStopped` when the card on screen is used, on another phone for example. */
export function useCardWatch(owner: string, onStopped: () => void) {
  useEffect(() => {
    const timer = setInterval(() => {
      if (document.hidden) return;
      readCard(owner)
        .then(({ card }) => card?.stoppedAt && onStopped())
        .catch(() => undefined); // The next look comes in a few seconds.
    }, WATCH_MS);
    return () => clearInterval(timer);
  }, [owner]);
}

/** Where a scanned card leads: one button. */
export function StopPage({ owner, secretHex }: { owner: string; secretHex: string }) {
  const [state, setState] = useState<CardState | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [tx, setTx] = useState<string | null>(null);

  const load = () =>
    readCard(owner)
      .then(setState)
      .catch((e: Error) => setError(e.message));
  useEffect(() => void load(), []);

  const whole = /^[0-9a-f]{64}$/i.test(secretHex);
  const stopped = Boolean(state?.card?.stoppedAt);
  const valid = whole && state?.card?.hashHex === cardHash(secretHex);
  const stop = async () => {
    setBusy(true);
    setError(null);
    try {
      const done = await stopWithCard(owner, secretHex);
      setTx(done.explorerUrl ?? null);
      await load();
    } catch (e) {
      setError(e instanceof Error ? e.message : "The stop did not go through");
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-5 px-5 py-8" data-testid="stop-page">
      <p className="text-sm font-semibold text-slate-300">Parsec stop card</p>
      {!state && !error && <p className="text-lg text-slate-300">Reading the card on Stellar...</p>}
      {state && stopped && (
        <>
          <h1 className="text-3xl font-semibold text-[#F4F1EA]">Stopped.</h1>
          <p className="text-slate-300">
            No agent behind this card can pay any more. Only the owner can let them work again, with their own key and a new card.{" "}
            {tx && (
              <a className="text-[#F59E0B] underline" href={tx} target="_blank" rel="noreferrer">
                See the transaction
              </a>
            )}
          </p>
        </>
      )}
      {state && !stopped && valid && (
        <>
          <h1 className="text-3xl font-semibold text-[#F4F1EA]">Stop every agent?</h1>
          <p className="text-slate-300">One press, and none of the owner's agents can pay. No money moves. Only the owner can let them work again.</p>
          <button
            type="button"
            disabled={busy}
            onClick={() => void stop()}
            data-testid="use-card"
            className="w-full rounded-xl bg-[#EF4444] px-6 py-6 text-xl font-bold text-[#090C12] hover:bg-[#F87171] disabled:opacity-60"
          >
            {busy ? "Stopping..." : "STOP"}
          </button>
        </>
      )}
      {state && !stopped && !valid && (
        <>
          <h1 className="text-2xl font-semibold text-[#F4F1EA]">This card does not work</h1>
          <p className="text-slate-300">
            {!whole ? "Part of the link is missing. Scan the code again." : state.card ? "The owner has replaced it with a newer card." : "Nothing on Stellar Testnet has a card under this address."}
          </p>
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-[#EF4444]">
          {error}
        </p>
      )}
      {error && state && whole && (
        <p className="break-all text-xs text-slate-400">
          Anyone can also send it without this site: <span className="mono-tabular">{stopCommand(state.stopCardId, owner, secretHex)}</span>
        </p>
      )}
      <p className="text-xs text-slate-400">
        Address on the card:{" "}
        <a className="mono-tabular underline" href={contractUrl(owner)} target="_blank" rel="noreferrer">
          {shortHash(owner, 6, 6)}
        </a>
        , Stellar Testnet
      </p>
    </main>
  );
}

const SNIPPET = (stopCardId: string) => `use soroban_sdk::{contractclient, Address, BytesN, Env};

#[contractclient(name = "StopCardClient")]
pub trait StopCard {
    fn register(env: Env, owner: Address, card_hash: BytesN<32>);
    fn is_stopped(env: Env, owner: Address) -> bool;
}

// ${stopCardId}
// In your constructor:
StopCardClient::new(&env, &stop_card).register(&env.current_contract_address(), &card_hash);

// Before every payment:
if StopCardClient::new(&env, &stop_card).is_stopped(&env.current_contract_address()) {
    return Err(Error::Stopped);
}`;

/** The same card for a contract somebody else wrote. */
export function CardForYourContract() {
  const [secretHex] = useState(newCardSecret);
  const [stopCardId, setStopCardId] = useState<string | null>(null);
  const [owner, setOwner] = useState("");
  const [found, setFound] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [copied, setCopied] = useState<"code" | "hash" | null>(null);

  useEffect(() => {
    fetch("/api/vaults/deploy-custom")
      .then((r) => r.json() as Promise<{ stopCardId?: string | null }>)
      .then((p) => setStopCardId(p.stopCardId ?? null))
      .catch(() => setMessage("The API did not answer. Reload the page."));
  }, []);

  const check = async () => {
    setMessage(null);
    setFound(null);
    if (!/^[CG][A-Z2-7]{55}$/.test(owner)) return setMessage("Enter the C... address of your contract");
    try {
      const { card } = await readCard(owner);
      if (!card) setMessage("That contract has not registered a card yet.");
      else if (card.hashHex !== cardHash(secretHex)) setMessage("That contract has a card, but not this one. Use the hash above.");
      else if (card.stoppedAt) setMessage("That contract is stopped already.");
      else setFound(owner);
    } catch (e) {
      setMessage(e instanceof Error ? e.message : "The card could not be read");
    }
  };

  if (!stopCardId) return <p className="text-sm text-slate-300">{message ?? "Loading..."}</p>;
  return (
    <div className="space-y-6 text-sm text-slate-300" data-testid="card-maker">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold text-[#F4F1EA]">A stop card for your own contract</h1>
        <p>
          The stop card is a contract of its own, shared by everyone who wants one. Yours asks it before each payment. Whoever holds the paper can stop your contract. Nobody but your contract can start it again. It has no
          admin and cannot be changed:{" "}
          <a className="mono-tabular text-[#F59E0B] underline" href={contractUrl(stopCardId)} target="_blank" rel="noreferrer">
            {shortHash(stopCardId, 6, 6)}
          </a>
        </p>
      </div>
      <section className="space-y-2">
        <h2 className="font-semibold text-[#F4F1EA]">1. Add two calls</h2>
        <pre className="overflow-x-auto rounded-lg bg-[#111622] p-3 text-xs text-slate-200">{SNIPPET(stopCardId)}</pre>
        <button type="button" className={BUTTON} onClick={() => void copyText(SNIPPET(stopCardId)).then((ok) => setCopied(ok ? "code" : null))}>
          {copied === "code" ? "Copied" : "Copy"}
        </button>
        <p className="text-xs text-slate-400">
          On an OpenZeppelin smart account you write no code: add the same contract as a policy to your agent's rule, with the hash as its parameter, and keep another rule for yourself. A whole contract that does it is in{" "}
          <span className="mono-tabular">examples/drip</span>.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="font-semibold text-[#F4F1EA]">2. Deploy it with this hash</h2>
        <p className="mono-tabular break-all rounded-lg bg-[#111622] p-3 text-xs text-slate-200" data-testid="maker-hash">
          {cardHash(secretHex)}
        </p>
        <button type="button" className={BUTTON} onClick={() => void copyText(cardHash(secretHex)).then((ok) => setCopied(ok ? "hash" : null))}>
          {copied === "hash" ? "Copied" : "Copy"}
        </button>
        <p className="text-xs text-slate-400">The secret behind it was made in this browser and stays on this page until you print it. Keep the page open.</p>
      </section>
      <section className="space-y-3">
        <h2 className="font-semibold text-[#F4F1EA]">3. Print the card</h2>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            void check();
          }}
        >
          <label className="min-w-0 flex-1 basis-56 text-xs text-slate-400">
            Address of your contract
            <input className={`${FIELD} mono-tabular`} value={owner} onChange={(e) => setOwner(e.target.value.trim())} placeholder="C..." data-testid="maker-owner" />
          </label>
          <button type="submit" className={BUTTON}>
            Check
          </button>
        </form>
        {message && (
          <p role="alert" className="text-[#F87171]">
            {message}
          </p>
        )}
        {found && <PaperCard owner={found} secretHex={secretHex} stopCardId={stopCardId} />}
      </section>
    </div>
  );
}

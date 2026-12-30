import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { useEffect, useMemo, useState } from "react";
import { contractUrl, shortHash } from "../format.js";
import { homeHref } from "../view.js";
import { type FoundKey, keyIn, readFoundKey, reportLeakedKey, xlmText } from "../openKey.js";

const FIELD = "mt-1 w-full rounded-lg border border-slate-700 bg-[#090C12] px-3 py-2 text-sm text-slate-100 focus:border-[#F59E0B] focus:outline-none";

/** The only way from this page to the rest of the site. */
const HomeLink = () => (
  <a href={homeHref()} className="flex items-center gap-3 self-start text-lg font-semibold tracking-[0.2em] text-[#F4F1EA]">
    <img src="/favicon.svg" alt="" width={28} height={28} />
    PARSEC
  </a>
);

/** `/?view=found`: somebody found the key of an agent and hands it in for the reward its owner set aside. */
export function FoundKeyPage() {
  const [text, setText] = useState("");
  const [to, setTo] = useState("");
  const [key, setKey] = useState<FoundKey | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<{ explorerUrl: string; rewardXlm: number } | null>(null);
  const found = useMemo(() => keyIn(text), [text]);
  const agent = found && Keypair.fromSecret(found.agentSecret).publicKey();

  useEffect(() => {
    setKey(null);
    setError(null);
    if (!found || !agent) return;
    let gone = false;
    readFoundKey(found.vaultId, agent)
      .then((k) => !gone && setKey(k))
      .catch((e: Error) => !gone && setError(e.message));
    return () => void (gone = true);
  }, [found?.vaultId, agent]);

  const validTo = StrKey.isValidEd25519PublicKey(to) || StrKey.isValidContract(to);
  const handIn = async () => {
    if (!found) return;
    setBusy(true);
    setError(null);
    try {
      setDone(await reportLeakedKey({ ...found, finder: to }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "The key could not be handed in");
    } finally {
      setBusy(false);
    }
  };

  if (done) {
    return (
      <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-5 px-5 py-8" data-testid="found-page">
      <HomeLink />
        <h1 className="text-3xl font-semibold text-[#F4F1EA]">That key is dead.</h1>
        <p className="text-slate-300">
          {done.rewardXlm > 0 ? `${xlmText(done.rewardXlm)} went to ${shortHash(to, 5, 4)} in the same transaction. ` : "There was no reward for it, but the key can never pay again. "}
          <a className="text-[#F59E0B] underline" href={done.explorerUrl} target="_blank" rel="noreferrer">
            See it on Stellar
          </a>
        </p>
      </main>
    );
  }

  return (
    <main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-5 px-5 py-8" data-testid="found-page">
      <HomeLink />
      <h1 className="text-3xl font-semibold text-[#F4F1EA]">Found the key of an agent?</h1>
      <p className="text-slate-300">Hand it in. The key stops working for good, and you get what its owner set aside for you. You need nobody's permission.</p>
      <label className="block text-sm text-slate-300">
        Paste what you found, for example the whole settings file
        <textarea value={text} onChange={(e) => setText(e.target.value)} rows={6} spellCheck={false} className={`${FIELD} mono-tabular`} data-testid="found-text" />
      </label>
      {text.trim() && !found && <p className="text-sm text-slate-400">I need the wallet (C...) and the secret key (S...) in it.</p>}
      {found && key && !key.known && <p className="text-sm text-slate-300">This wallet does not know that key.</p>}
      {found && key?.revoked && <p className="text-sm text-slate-300">Somebody handed this key in already. It cannot pay any more.</p>}
      {found && key?.known && !key.revoked && (
        <>
          <p className="text-lg text-[#F4F1EA]" data-testid="found-reward">
            {key.rewardXlm > 0 ? `Reward: ${xlmText(key.rewardXlm)}` : key.setAsideXlm > 0 ? "The key has spent its daily limit, so the reward is gone for now. You can still end the key." : "No reward is set aside. You can still end the key."}{" "}
            <a className="mono-tabular text-sm text-slate-400 underline" href={contractUrl(found.vaultId)} target="_blank" rel="noreferrer">
              wallet {shortHash(found.vaultId, 5, 4)}
            </a>
          </p>
          <label className="block text-sm text-slate-300">
            Your Stellar Testnet address
            <input value={to} onChange={(e) => setTo(e.target.value.trim())} placeholder="G..." className={`${FIELD} mono-tabular`} data-testid="found-to" />
          </label>
          <button type="button" disabled={busy || !validTo} onClick={() => void handIn()} data-testid="hand-in" className="w-full rounded-xl bg-[#F59E0B] px-6 py-4 text-lg font-bold text-[#090C12] hover:bg-[#FBBF24] disabled:opacity-60">
            {busy ? "Handing it in..." : "End this key"}
          </button>
        </>
      )}
      {error && (
        <p role="alert" className="text-sm text-[#EF4444]">
          {error}
        </p>
      )}
      <p className="text-xs text-slate-400">The secret stays in this browser. What leaves it is a signature that names the wallet and your address, so a copy of it pays nobody else.</p>
    </main>
  );
}

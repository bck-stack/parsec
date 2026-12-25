import { Contract, StrKey, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { bytesToHex } from "./pq-payloads.js";

/**
 * Checks what Parsec says about its recorded transactions and its contract code against the public
 * ledger. Runs in a visitor's browser: only public Stellar servers are asked, no key is needed.
 */

/** Stellar's public Testnet servers, the only hosts besides its own that the web app may connect to. */
/** The public network, for reading only: Parsec runs on Testnet. */
export const STELLAR_PUBLIC = { horizonUrl: "https://horizon.stellar.org" } as const;
export const STELLAR_TESTNET = { rpcUrl: "https://soroban-testnet.stellar.org", horizonUrl: "https://horizon-testnet.stellar.org", networkPassphrase: "Test SDF Network ; September 2015" } as const;

const NATIVE_DECIMALS = 7;

/** What the ledger has to say for a claim to hold. Only the listed properties are compared. */
export interface Expected {
  succeeded: boolean;
  fn: string;
  contract?: string;
  /** Account that sent the transaction. */
  sender?: string;
  /** First argument of the call, for a transfer the account that pays. */
  payer?: string;
  /** Money that has to move in this transaction. */
  moves?: { from: string; to: string; stroops: string; asset: "XLM" | "USDC" };
  notBefore?: number;
  notAfter?: number;
}

export interface LedgerClaim {
  group: string;
  text: string;
  txHash: string;
  expected: Expected;
}

export interface LedgerTransaction {
  succeeded: boolean;
  ledger: number;
  sender: string;
  /** Null when the transaction calls no contract. */
  call: { contract: string; fn: string; firstArg: unknown } | null;
  transfers: { from: string; to: string; stroops: string; asset: string }[];
}
export type ReadTransaction = (hash: string) => Promise<LedgerTransaction>;

export interface ClaimResult {
  claim: LedgerClaim;
  status: "confirmed" | "wrong" | "unanswered";
  problems: string[];
}

interface HorizonOperation {
  type: string;
  function?: string;
  parameters?: { value: string }[];
  asset_balance_changes?: { type: string; from?: string; to?: string; amount: string; asset_type: string; asset_code?: string }[];
  transaction: { successful: boolean; ledger: number; source_account: string };
}

const NOT_FOUND = "not on the ledger";

/** "0.0500000" to "500000", without floating point. */
const toStroops = (amount: string): string => {
  const [whole, fraction = ""] = amount.split(".");
  return BigInt(whole + fraction.padEnd(NATIVE_DECIMALS, "0")).toString();
};

function decodeCall(op: HorizonOperation): LedgerTransaction["call"] {
  if (op.type !== "invoke_host_function" || !op.function?.endsWith("InvokeContract")) return null;
  const [contract, fn, firstArg] = (op.parameters ?? []).slice(0, 3).map((p) => scValToNative(xdr.ScVal.fromXDR(p.value, "base64")) as unknown);
  return { contract: String(contract), fn: String(fn), firstArg };
}

/** Reads one transaction from Horizon, which keeps every Testnet transaction until the next reset. */
export const horizonReader =
  (horizonUrl: string): ReadTransaction =>
  async (hash) => {
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await fetch(`${horizonUrl}/transactions/${hash}/operations?join=transactions&limit=1`, { signal: AbortSignal.timeout(15_000) });
        if (res.status === 404) throw new Error(NOT_FOUND);
        if (!res.ok) throw new TypeError(`Horizon answered HTTP ${res.status}`);
        const op = ((await res.json()) as { _embedded: { records: HorizonOperation[] } })._embedded.records[0];
        if (!op) throw new Error(NOT_FOUND);
        return {
          succeeded: op.transaction.successful,
          ledger: op.transaction.ledger,
          sender: op.transaction.source_account,
          call: decodeCall(op),
          transfers: (op.asset_balance_changes ?? [])
            .filter((c) => c.type === "transfer")
            .map((c) => ({ from: c.from ?? "", to: c.to ?? "", stroops: toStroops(c.amount), asset: c.asset_type === "native" ? "XLM" : (c.asset_code ?? "") })),
        };
      } catch (e) {
        if (attempt >= 3 || (e as Error).message === NOT_FOUND) throw e;
        await new Promise((r) => setTimeout(r, 1_000 * 2 ** attempt));
      }
    }
  };

/** Every way in which the ledger contradicts the claim. */
export function compareWithLedger(expected: Expected, tx: LedgerTransaction): string[] {
  const problems: string[] = [];
  if (tx.succeeded !== expected.succeeded) problems.push(tx.succeeded ? "it went through" : "it failed");
  if (tx.call?.fn !== expected.fn) problems.push(`it called ${tx.call?.fn ?? "no contract"}, not ${expected.fn}`);
  if (expected.contract && tx.call?.contract !== expected.contract) problems.push(`it called contract ${tx.call?.contract ?? "none"}`);
  if (expected.sender && tx.sender !== expected.sender) problems.push(`it was sent by ${tx.sender}`);
  if (expected.payer && tx.call?.firstArg !== expected.payer) problems.push(`the payer is ${String(tx.call?.firstArg)}`);
  if (expected.notBefore !== undefined && tx.ledger < expected.notBefore) problems.push(`it is in ledger ${tx.ledger}, before ${expected.notBefore}`);
  if (expected.notAfter !== undefined && tx.ledger > expected.notAfter) problems.push(`it is in ledger ${tx.ledger}, after ${expected.notAfter}`);
  const m = expected.moves;
  if (m && !tx.transfers.some((t) => t.from === m.from && t.to === m.to && t.stroops === m.stroops && t.asset === m.asset)) {
    problems.push(`it does not move ${Number(m.stroops) / 10 ** NATIVE_DECIMALS} ${m.asset} as claimed`);
  }
  return problems;
}

/** Asks the ledger about every claim, five at a time. */
export async function checkClaims(read: ReadTransaction, claims: LedgerClaim[], onResult?: (result: ClaimResult) => void): Promise<ClaimResult[]> {
  const results: ClaimResult[] = new Array(claims.length);
  let next = 0;
  const worker = async () => {
    while (next < claims.length) {
      const index = next++;
      const claim = claims[index]!;
      let result: ClaimResult;
      try {
        const problems = compareWithLedger(claim.expected, await read(claim.txHash));
        result = { claim, status: problems.length ? "wrong" : "confirmed", problems };
      } catch (e) {
        const message = (e as Error).message;
        result = { claim, status: message === NOT_FOUND ? "wrong" : "unanswered", problems: [message] };
      }
      results[index] = result;
      onResult?.(result);
    }
  };
  await Promise.all(Array.from({ length: 5 }, worker));
  return results;
}

interface Proof {
  txHash: string;
}
/** The recorded proofs, as `deployments/testnet.json` and `/api/state` carry them. */
export interface RecordedRun {
  contracts: { xlmSacId: string; usdcSacId: string; fleetManagerId: string; channelId: string; treasuryVaults: string[]; fleetVaults: string[]; priceGuardId: string; redstoneAdapterId: string; batchId: string; stopCardId: string; drillStopCardId: string; chainlinkAdapterId: string; hiddenLimitsId: string; usdPolicyId: string; x402VaultId: string; smartAccountVerifierId: string };
  wasmHashes: Record<"priceGuard" | "treasury" | "lockdown" | "channel" | "fleetManager" | "redstoneAdapter" | "chainlinkAdapter" | "killSwitch" | "batch" | "stopCard" | "hiddenLimits" | "usdPolicy" | "smartAccount" | "smartAccountVerifier", string>;
  proofs: Record<
    | "depositMuxed" | "setAgentPolicy" | "agentSpend" | "delegatedAgentSpend" | "openChannel" | "settleVoucher" | "reconcile"
    | "pqWithdraw" | "pqWithdrawRecoveryCli" | "customAccountCheckAuth" | "activateFleetLockdown" | "restoreFleetNormal" | "fleetKeyRotated",
    Proof
  > & {
    delegatedSacTransfer: Proof & { amountStroops: string; recipient: string };
    x402AgentPayment: Proof & {
      payer: string;
      payTo: string;
      amountStroops: string;
      publicFacilitator: Proof & { amountStroops: string };
      /** The same through the same public service, from a fleet vault. */
      fleetVault: Proof & { payer: string; amountStroops: string };
      blocked: { overCap: Proof; attackerPayTo: Proof };
    };
    outsideSellers: Proof & { payer: string; purchases: (Proof & { seller: string; payTo: string; amountStroops: string })[] };
    fleetAgentsFreeze: Proof & { ledger: number; restoreTxHash: string; agents: { agent: string; vaultId: string; lastPaymentTx: string; failedTx: string | null }[] };
    killSwitch: Proof & {
      ledger: number;
      killSwitchId: string;
      wallets: { contractId: string }[];
      openZeppelinAccount: { contractId: string; source: { sha256: Record<string, string> } };
      paidBefore: string[];
      refused: (Proof & { account: string })[];
      resumeTxHash: string;
      paidAfterResume: string;
    };
    stopCard: Proof & {
      ledger: number;
      usedBy: string;
      killSwitchId: string;
      paidBefore: string[];
      approvalTxHash: string;
      wallets: { contractId: string }[];
      refused: (Proof & { account: string })[];
      resumeTxHash: string;
      oldApprovalRefused: Proof;
      paidAfterResume: string;
      openZeppelinAccount: { contractId: string; source: { sha256: Record<string, string> }; paid: string; stopTxHash: string; refused: Proof; reopenTxHash: string; paidAgain: string };
      drip: { contractId: string; paid: string; stopTxHash: string; refused: Proof };
    };
    sharedCap: Proof & { killSwitchId: string; wallets: { contractId: string }[]; paid: string[]; refused: Proof };
    helper: Proof & { wallet: string; agent: string; helperPaid: string; overLimit: Proof; revokeTxHash: string; agentPaidAgain: string; afterRevocation: Proof };
    leakedKey: Proof & { wallet: string; finder: string; rewardStroops: string; rewardTxHash: string; refused: Proof };
    hiddenLimits: Proof & { wallet: string; agent: string; paid: string; refused: Proof; forged: Proof };
    alarmDrill: Proof & { ledger: number; finder: string; wallet: string; paidBefore: string; refused: Proof; paidAfter: string };
    usdPolicy: Proof & { account: string; source: { sha256: Record<string, string> }; router: string; paid: string; overLimit: Proof; badSwap: Proof };
    existingAccount: Proof & { account: string; owner: string; stranger: string; source: { sha256: Record<string, string> }; paidStranger: string; sameAgain: Proof; paidListed: string; overLimit: Proof; stopTxHash: string; stopped: Proof; reopenTxHash: string; paidAgain: string };
    threeWallets: Proof & { wallets: { contractId: string }[]; paid: string[] };
  };
}

/** Everything Parsec claims about its recorded transactions, each with what the ledger has to show. */
export function ledgerClaims(d: RecordedRun): LedgerClaim[] {
  const { contracts: c, proofs: p } = d;
  const alpha = c.treasuryVaults[0]!;
  const claims: LedgerClaim[] = [];
  const claim = (group: string, text: string, txHash: string, fn: string, rest: Omit<Expected, "fn" | "succeeded"> & { succeeded?: boolean } = {}) =>
    claims.push({ group, text, txHash, expected: { succeeded: true, fn, ...rest } });

  const freeze = p.fleetAgentsFreeze;
  const eight = "One order stopped eight agents while they were paying";
  claim(eight, "The order to stop, one transaction for the whole fleet", freeze.txHash, "activate_fleet_lockdown", { contract: c.fleetManagerId, notBefore: freeze.ledger, notAfter: freeze.ledger });
  freeze.agents.forEach((a, i) => {
    claim(eight, `Agent ${i + 1}: its last payment settled no later than the order`, a.lastPaymentTx, "agent_spend", { contract: a.vaultId, sender: a.agent, notAfter: freeze.ledger });
    if (a.failedTx) claim(eight, `Agent ${i + 1}: the payment that was already on its way failed`, a.failedTx, "agent_spend", { succeeded: false, contract: a.vaultId, sender: a.agent, notBefore: freeze.ledger });
  });
  claim(eight, "The fleet was switched on again afterwards", freeze.restoreTxHash, "restore_fleet_normal", { contract: c.fleetManagerId, notBefore: freeze.ledger });

  const k = p.killSwitch;
  const two = "One signature stopped Parsec wallets and an account built on OpenZeppelin's contracts";
  const accounts = [...k.wallets.map((w, i) => [w.contractId, `Parsec wallet ${i + 1}`] as const), [k.openZeppelinAccount.contractId, "The OpenZeppelin account"] as const];
  const nameOf = (id: string) => accounts.find(([a]) => a === id)?.[1] ?? id;
  accounts.forEach(([id, name], i) => claim(two, `${name} paid before the order`, k.paidBefore[i]!, "transfer", { contract: c.xlmSacId, payer: id, notAfter: k.ledger }));
  claim(two, "The order: one transaction for all three", k.txHash, "pq_freeze_all", { contract: k.killSwitchId, notBefore: k.ledger, notAfter: k.ledger });
  for (const r of k.refused) claim(two, `${nameOf(r.account)} was refused after the order`, r.txHash, "transfer", { succeeded: false, contract: c.xlmSacId, payer: r.account, notBefore: k.ledger });
  claim(two, "The order to go on", k.resumeTxHash, "pq_resume_all", { contract: k.killSwitchId, notBefore: k.ledger });
  claim(two, "The OpenZeppelin account paid again", k.paidAfterResume, "transfer", { contract: c.xlmSacId, payer: k.openZeppelinAccount.contractId, notBefore: k.ledger });

  const s = p.stopCard;
  const paper = "A stranger showed a stop card, and everything it was made for stopped";
  const ofWallet = (id: string, text: string, txHash: string, rest: Omit<Expected, "fn" | "succeeded"> & { succeeded?: boolean } = {}, group = paper) => claim(group, text, txHash, "transfer", { contract: c.xlmSacId, payer: id, ...rest });
  s.wallets.forEach((w, i) => ofWallet(w.contractId, `Wallet ${i + 1} paid before`, s.paidBefore[i]!, { notAfter: s.ledger }));
  claim(paper, "Its owner approved one large payment, which was still open", s.approvalTxHash, "pq_approve_payment", { contract: s.wallets[0]!.contractId, notAfter: s.ledger });
  claim(paper, "The card, used from an account that has nothing to do with the owner", s.txHash, "stop", { contract: c.stopCardId, sender: s.usedBy, notBefore: s.ledger, notAfter: s.ledger });
  s.refused.forEach((r, i) => ofWallet(r.account, `Wallet ${i + 1} was refused afterwards`, r.txHash, { succeeded: false, notBefore: s.ledger }));
  claim(paper, "The owner's order to go on, with a new card", s.resumeTxHash, "run", { contract: c.batchId, notBefore: s.ledger });
  ofWallet(s.wallets[0]!.contractId, "The payment approved before the stop is void", s.oldApprovalRefused.txHash, { succeeded: false, notBefore: s.ledger });
  ofWallet(s.wallets[0]!.contractId, "A payment within the limits went through again", s.paidAfterResume, { notBefore: s.ledger });
  const oz = s.openZeppelinAccount;
  ofWallet(oz.contractId, "An OpenZeppelin account with a card of its own paid", oz.paid);
  claim(paper, "Its card was used", oz.stopTxHash, "stop", { contract: c.stopCardId, sender: s.usedBy });
  ofWallet(oz.contractId, "It was refused afterwards", oz.refused.txHash, { succeeded: false });
  claim(paper, "Its owner opened it again with a new card", oz.reopenTxHash, "reopen", { contract: c.stopCardId });
  ofWallet(oz.contractId, "And it paid again", oz.paidAgain);
  claim(paper, "A small contract without any of Parsec's code paid", s.drip.paid, "pay", { contract: s.drip.contractId });
  claim(paper, "Its card was used as well", s.drip.stopTxHash, "stop", { contract: c.stopCardId, sender: s.usedBy });
  claim(paper, "It refused to pay afterwards", s.drip.refused.txHash, "pay", { succeeded: false, contract: s.drip.contractId });

  const cap = "Separate budgets stay inside a common one";
  claim(cap, "Two wallets got one dollar cap", p.sharedCap.txHash, "pq_set_shared_cap", { contract: p.sharedCap.killSwitchId });
  p.sharedCap.paid.forEach((tx, i) => ofWallet(p.sharedCap.wallets[i]!.contractId, `Wallet ${i + 1} paid within it`, tx, {}, cap));
  ofWallet(p.sharedCap.wallets[1]!.contractId, "Wallet 2 was refused for what wallet 1 had spent", p.sharedCap.refused.txHash, { succeeded: false }, cap);
  const h = p.helper;
  claim(cap, "An agent gave a helper part of its own budget", h.txHash, "set_helper", { contract: h.wallet, sender: h.agent });
  ofWallet(h.wallet, "The helper paid", h.helperPaid, {}, cap);
  ofWallet(h.wallet, "It was refused above its own limit", h.overLimit.txHash, { succeeded: false }, cap);
  claim(cap, "The owner revoked the agent, and later let it in again", h.revokeTxHash, "pq_set_agent_policy", { contract: h.wallet });
  ofWallet(h.wallet, "The agent paid again", h.agentPaidAgain, {}, cap);
  ofWallet(h.wallet, "The helper it had hired stayed out", h.afterRevocation.txHash, { succeeded: false }, cap);

  const l = p.leakedKey;
  const leak = "A stolen key handed itself in";
  claim(leak, "The savings set a reward aside", l.rewardTxHash, "pq_set_leak_reward", { contract: l.wallet });
  claim(leak, "Whoever had the key reported it and got the reward", l.txHash, "report_leaked_key", { contract: l.wallet, sender: l.finder, moves: { from: l.wallet, to: l.finder, stroops: l.rewardStroops, asset: "XLM" } });
  ofWallet(l.wallet, "The key was refused from then on", l.refused.txHash, { succeeded: false }, leak);

  const secret = p.hiddenLimits;
  const zero = "An agent paid within limits that nobody else can read";
  claim(zero, "It proved that this payee and this amount are allowed", secret.txHash, "show", { contract: c.hiddenLimitsId, sender: secret.agent });
  ofWallet(secret.wallet, "Then it paid", secret.paid, {}, zero);
  ofWallet(secret.wallet, "A payment above what it had shown was refused", secret.refused.txHash, { succeeded: false }, zero);
  claim(zero, "The same proof with higher limits written next to it was refused", secret.forged.txHash, "show", { succeeded: false, contract: c.hiddenLimitsId });

  const drill = p.alarmDrill;
  const alarm = "A drill of the signature alarm";
  ofWallet(drill.wallet, "A wallet paid before", drill.paidBefore, { notAfter: drill.ledger }, alarm);
  claim(alarm, "A stranger signed with the drill key and raised the alarm", drill.txHash, "raise_alarm", { contract: c.drillStopCardId, sender: drill.finder, notBefore: drill.ledger, notAfter: drill.ledger });
  ofWallet(drill.wallet, "The wallet was refused", drill.refused.txHash, { succeeded: false, notBefore: drill.ledger }, alarm);
  ofWallet(drill.wallet, "It paid again when the drill was over", drill.paidAfter, { notBefore: drill.ledger }, alarm);

  const u = p.usdPolicy;
  const dollars = "An account built on OpenZeppelin's contracts, with dollar limits";
  ofWallet(u.account, "Its agent paid", u.paid, {}, dollars);
  ofWallet(u.account, "It was refused above the limit", u.overLimit.txHash, { succeeded: false }, dollars);
  claim(dollars, "It swapped XLM for USDC on Soroswap at the price the oracles agree on", u.txHash, "swap_exact_tokens_for_tokens", { contract: u.router });
  claim(dollars, "A swap that could have returned half of that was refused", u.badSwap.txHash, "swap_exact_tokens_for_tokens", { succeeded: false, contract: u.router });

  const e = p.existingAccount;
  const kept = "An account that was there before got limits and a stop card, and kept its money and its keys";
  ofWallet(e.account, "Its agent paid 20 XLM to a stranger", e.paidStranger, { moves: { from: e.account, to: e.stranger, stroops: "200000000", asset: "XLM" } }, kept);
  claim(kept, "The owner added the limits and the card, both in one transaction", e.txHash, "run", { contract: c.batchId });
  ofWallet(e.account, "The same payment to the same stranger was refused", e.sameAgain.txHash, { succeeded: false }, kept);
  ofWallet(e.account, "A small payment to the address on the list went through", e.paidListed, {}, kept);
  ofWallet(e.account, "20 XLM to that address were refused", e.overLimit.txHash, { succeeded: false }, kept);
  claim(kept, "Its card was used", e.stopTxHash, "stop", { contract: c.stopCardId });
  ofWallet(e.account, "The small payment was refused too", e.stopped.txHash, { succeeded: false }, kept);
  claim(kept, "Its owner opened it again with a new card", e.reopenTxHash, "reopen", { contract: c.stopCardId });
  ofWallet(e.account, "Its agent paid again", e.paidAgain, {}, kept);

  const three = p.threeWallets;
  const together = "Three wallets opened in one transaction";
  claim(together, "The wallets, their switch and its stop card", three.txHash, "run", { contract: c.batchId });
  three.paid.forEach((tx, i) => ofWallet(three.wallets[i]!.contractId, `Wallet ${i + 1} paid`, tx, {}, together));

  const x = p.x402AgentPayment;
  const shop = "An agent bought with x402, and only within its limits";
  const pays = (from: string, to: string, stroops: string, asset: "XLM" | "USDC") => ({ contract: asset === "XLM" ? c.xlmSacId : c.usdcSacId, payer: from, moves: { from, to, stroops, asset } });
  for (const b of p.outsideSellers.purchases) claim(shop, `It paid ${Number(b.amountStroops) / 1e7} USDC to ${b.seller}, a seller outside this project`, b.txHash, "transfer", pays(p.outsideSellers.payer, b.payTo, b.amountStroops, "USDC"));
  claim(shop, `It paid ${Number(x.amountStroops) / 1e7} XLM for an API call`, x.txHash, "transfer", pays(x.payer, x.payTo, x.amountStroops, "XLM"));
  claim(shop, "The public x402.org service settled a payment of the same wallet", x.publicFacilitator.txHash, "transfer", pays(x.payer, x.payTo, x.publicFacilitator.amountStroops, "XLM"));
  claim(shop, "And one of a wallet that takes its code from the fleet", x.fleetVault.txHash, "transfer", pays(x.fleetVault.payer, x.payTo, x.fleetVault.amountStroops, "XLM"));
  claim(shop, "A payment over its limit was refused", x.blocked.overCap.txHash, "transfer", { succeeded: false, contract: c.xlmSacId, payer: x.payer });
  claim(shop, "A payment to a stranger was refused", x.blocked.attackerPayTo.txHash, "transfer", { succeeded: false, contract: c.xlmSacId, payer: x.payer });

  const one = "The life of one wallet";
  const alphaCall = (text: string, proof: Proof, fn: string, rest = {}) => claim(one, text, proof.txHash, fn, { contract: alpha, ...rest });
  alphaCall("Money came in and was divided into reserve, tax and spending money", p.depositMuxed, "deposit_muxed");
  alphaCall("Its post-quantum key set the agent's limits", p.setAgentPolicy, "pq_set_agent_policy");
  alphaCall("The agent paid within them", p.agentSpend, "agent_spend");
  alphaCall("A separate agent key paid by delegation", p.delegatedAgentSpend, "agent_spend");
  claim(one, "The agent paid with a plain token transfer", p.delegatedSacTransfer.txHash, "transfer", pays(alpha, p.delegatedSacTransfer.recipient, p.delegatedSacTransfer.amountStroops, "XLM"));
  claim(one, "It opened a payment channel", p.openChannel.txHash, "open_channel", { contract: c.channelId });
  claim(one, "Ten small payments settled as one", p.settleVoucher.txHash, "settle_voucher", { contract: c.channelId });
  alphaCall("A direct deposit was booked", p.reconcile, "reconcile_direct_muxed_deposit");
  alphaCall("Its post-quantum key took money out of the reserve", p.pqWithdraw, "pq_withdraw");
  alphaCall("So did the offline recovery page", p.pqWithdrawRecoveryCli, "pq_withdraw");
  claim(one, "Its post-quantum key approved a token allowance", p.customAccountCheckAuth.txHash, "approve", { contract: c.xlmSacId, payer: alpha });
  claim(one, "The key that set the fleet up handed over to the one that runs it", p.fleetKeyRotated.txHash, "pq_rotate_guardian", { contract: c.fleetManagerId });
  claim(one, `The whole fleet of ${c.fleetVaults.length} was stopped`, p.activateFleetLockdown.txHash, "activate_fleet_lockdown", { contract: c.fleetManagerId });
  claim(one, "And switched on again", p.restoreFleetNormal.txHash, "restore_fleet_normal", { contract: c.fleetManagerId });
  return claims;
}

export interface CodeResult {
  name: string;
  ok: boolean;
  /** What the ledger answered, in one line. */
  detail: string;
}

type LedgerEntries = Pick<rpc.Server, "getLedgerEntries">;

/** Hashes the code that the ledger holds, and checks which code each contract runs. */
export async function checkCode(server: LedgerEntries, d: RecordedRun): Promise<CodeResult[]> {
  const { contracts: c, wasmHashes: w, proofs: p } = d;
  const code: [name: string, hash: string, contractId?: string][] = [
    ["Fleet manager", w.fleetManager, c.fleetManagerId],
    ["Wallet", w.treasury, c.x402VaultId],
    ["Wallet while stopped", w.lockdown],
    ["Kill switch", w.killSwitch, p.killSwitch.killSwitchId],
    ["Price guard", w.priceGuard, c.priceGuardId],
    ["RedStone adapter", w.redstoneAdapter, c.redstoneAdapterId],
    ["Chainlink adapter", w.chainlinkAdapter, c.chainlinkAdapterId],
    ["Payment channel", w.channel, c.channelId],
    ["Batch payments", w.batch, c.batchId],
    ["Stop card and signature alarm", w.stopCard, c.stopCardId],
    ["Drill of the alarm", w.stopCard, c.drillStopCardId],
    ["Hidden limits", w.hiddenLimits, c.hiddenLimitsId],
    ["Dollar limits for other accounts", w.usdPolicy, c.usdPolicyId],
    ["OpenZeppelin's example account", w.smartAccount, p.existingAccount.account],
    ["OpenZeppelin's signature checker for it", w.smartAccountVerifier, c.smartAccountVerifierId],
  ];
  const openZeppelin = [p.killSwitch.openZeppelinAccount, p.stopCard.openZeppelinAccount, { contractId: p.usdPolicy.account, source: p.usdPolicy.source }];
  const instances = [...code.flatMap(([, , id]) => (id ? [id] : [])), ...openZeppelin.map((a) => a.contractId), ...c.fleetVaults];
  const { entries } = await server.getLedgerEntries(
    ...[...new Set(code.map(([, hash]) => hash))].map((hash) => xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") }))),
    ...instances.map((id) => new Contract(id).getFootprint()),
  );
  const onLedger = new Map<string, Uint8Array>();
  const runs = new Map<string, xdr.ContractExecutable>();
  for (const { val } of entries) {
    if (val.type === "contractCode") onLedger.set(bytesToHex(val.contractCode.hash.value), val.contractCode.code);
    if (val.type === "contractData" && val.contractData.val.type === "scvContractInstance") runs.set(String(scValToNative(xdr.ScVal.scvAddress(val.contractData.contract))), val.contractData.val.instance.executable);
  }
  const wasmOf = (id: string): string | null => {
    const e = runs.get(id);
    return e?.type === "contractExecutableWasm" ? bytesToHex(e.wasmHash.value) : null;
  };
  const results = await Promise.all(
    code.map(async ([name, hash, id]): Promise<CodeResult> => {
      const bytes = onLedger.get(hash);
      if (!bytes) return { name, ok: false, detail: "this code is not on the ledger" };
      const computed = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", new Uint8Array(bytes))));
      if (id && wasmOf(id) !== hash) return { name, ok: false, detail: `the contract runs ${wasmOf(id)?.slice(0, 16) ?? "other code"}` };
      return { name, ok: computed === hash, detail: `${bytes.length.toLocaleString("en-US")} bytes, SHA-256 ${computed.slice(0, 16)}...` };
    }),
  );
  const linked = c.fleetVaults.filter((id) => {
    const e = runs.get(id);
    return e?.type === "contractExecutableExternalRef" && e.externalRef.executableOwner.type === "scAddressTypeContract" && StrKey.encodeContract(e.externalRef.executableOwner.contractId.value) === c.fleetManagerId;
  }).length;
  results.push({ name: "Fleet", ok: linked === c.fleetVaults.length, detail: `${linked} of ${c.fleetVaults.length} wallets take their code from the fleet manager` });
  openZeppelin.forEach(({ contractId, source }, i) => {
    const runsOn = wasmOf(contractId);
    results.push({ name: `OpenZeppelin account ${i + 1}`, ok: runsOn === source.sha256["multisig_account_example.wasm"], detail: `runs ${runsOn?.slice(0, 16) ?? "other code"}..., the recorded build of OpenZeppelin's example` });
  });
  return results;
}

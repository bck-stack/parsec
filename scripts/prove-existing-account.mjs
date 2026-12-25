// Proof #27: an account that was there before, with an agent that could do anything, gets dollar limits
// and a stop card in one transaction.
//
//   1. An account from OpenZeppelin's own example. Its owner is an ordinary Stellar account, so a wallet
//      can sign for it. Its agent has a rule without any policy, and pays a stranger.
//   2. The owner puts `parsec-usd-policy` and `parsec-stop-card` on that rule. The same payment to the
//      same stranger is refused, a small one to the listed payee goes through, a big one does not.
//   3. Somebody shows the stop card, and the small payment is refused too. The owner makes a new card.
//
// Everything after step 1 goes through the calls that the page "Limits for an account you already have"
// uses: built and signed with the SDK, passed on by the API.
//
// Writes `proofs.existingAccount` to deployments/testnet.json.
//
// Usage: node scripts/prove-existing-account.mjs
import fs from "node:fs";
import path from "node:path";
import { StellarSdk, accountCallToSign, addPolicyCall, addRuleCall, bytesToHex, cardPolicyParams, reopenCardCall, signerScVal, transferCall, usdTermsScVal } from "../packages/sdk/dist/index.js";
import { address, assert, newSecret, openKit, run, saveProof, sha256Hex } from "./lib/proof-kit.mjs";

const { Keypair, xdr } = StellarSdk;
const OZ_DIR = path.resolve(import.meta.dirname, "fixtures/oz");
const OWNER = 0;
const AGENT = 1;
const SMALL = 100_000n;
/** 20 XLM, above $0.50 at any price of XLM over $0.025. */
const BIG = 200_000_000n;

run(async () => {
  const kit = await openKit();
  const { relay, merchant, xlmSacId, networkPassphrase } = kit;
  const { usdPolicyId, stopCardId, priceGuardId, usdcSacId, smartAccountVerifierId } = kit.deploy.contracts;
  const [owner, stranger] = await Promise.all([kit.stranger(), kit.stranger()]);
  const agent = Keypair.random();
  const ownerSigner = { kind: "address", address: owner.publicKey() };
  const agentSigner = { kind: "key", verifier: smartAccountVerifierId, publicKeyHex: bytesToHex(agent.rawPublicKey()) };

  // 1. The account as somebody else would have it.
  const account = await kit.create(Buffer.from(kit.deploy.wasmHashes.smartAccount, "hex"), [xdr.ScVal.scvString("owner"), xdr.ScVal.scvVec([signerScVal(ownerSigner)]), xdr.ScVal.scvMap([])]);
  const accountId = account.contractId;
  const signed = async (kp, signer, ruleId, call) => {
    const validUntilLedger = (await kit.server.getLatestLedger()).sequence + 60;
    const asked = accountCallToSign({ networkPassphrase, accountId, ruleId, signers: [signer], call, validUntilLedger });
    return { call, auth: asked.signed(asked.requests.map((r) => kp.sign(Buffer.from(r.digest)))) };
  };
  const send = async (list, probe) => relay.callAsSmartAccount({ accountId, calls: list.map((s) => s.call), auth: list.flatMap((s) => s.auth), probe });
  const byOwner = async (...calls) => {
    const list = [];
    for (const c of calls) list.push(await signed(owner, ownerSigner, OWNER, c));
    const done = await send(list);
    assert(done.status === "done", `the owner's order was refused: ${JSON.stringify(done)}`);
    return done;
  };
  const payment = (to, amount) => signed(agent, agentSigner, AGENT, transferCall(xlmSacId, accountId, to, amount));
  const paid = async (to, amount) => {
    const done = await send([await payment(to, amount)]);
    assert(done.status === "done", `a payment did not go through: ${JSON.stringify(done)}`);
    return done.txHash;
  };
  const refused = async (to, amount, name, probe) => {
    const done = await send([await payment(to, amount)], probe && (await payment(...probe)));
    assert(done.status === "refused" && done.txHash && done.refusal?.qualifiedName === name, `not refused with ${name}: ${JSON.stringify(done)}`);
    return { account: accountId, contractError: `#${done.refusal.code} ${name}`, txHash: done.txHash, explorerUrl: done.explorerUrl };
  };

  await byOwner(addRuleCall(accountId, { name: "agent", signers: [agentSigner], policies: [] }));
  await kit.submit(kit.call(xlmSacId, "transfer", [address(kit.sponsor.publicKey()), address(accountId), StellarSdk.nativeToScVal(500_000_000n, { type: "i128" })]));
  const paidStranger = await paid(stranger.publicKey(), BIG);
  console.log(`Account ${accountId}: its agent paid a stranger ${paidStranger}`);

  // 2. Limits and a card on the rule the agent signs under.
  const paper = newSecret();
  const terms = usdTermsScVal({
    priceGuard: priceGuardId,
    tokens: [{ tokenId: xlmSacId, symbol: "XLM" }, { tokenId: usdcSacId, symbol: "USDC" }],
    limits: { recipients: [merchant], perPaymentUsdE7: 500_000n, perDayUsdE7: 5_000_000n },
  });
  const attached = await byOwner(addPolicyCall(accountId, AGENT, [usdPolicyId, terms]), addPolicyCall(accountId, AGENT, [stopCardId, cardPolicyParams(sha256Hex(paper))]));
  console.log(`Limits and card attached: ${attached.txHash}`);
  const sameAgain = await refused(stranger.publicKey(), BIG, "UsdPolicyError::RecipientNotAllowed", [merchant, SMALL]);
  const paidListed = await paid(merchant, SMALL);
  const overLimit = await refused(merchant, BIG, "UsdPolicyError::PerPaymentCapExceeded");
  console.log(`The same payment refused ${sameAgain.txHash}, a listed payee paid ${paidListed}, over the limit ${overLimit.txHash}`);

  // 3. The card, and the way back.
  const stop = await relay.stopByCard(accountId, paper);
  const stopped = await refused(merchant, SMALL, "CardError::Stopped");
  const reopen = await byOwner(reopenCardCall(stopCardId, accountId, sha256Hex(newSecret())));
  const paidAgain = await paid(merchant, SMALL);
  console.log(`Stopped ${stop.txHash}, refused ${stopped.txHash}, reopened ${reopen.txHash}, paid ${paidAgain}`);

  saveProof("existingAccount", {
    label: "Proof #27: an OpenZeppelin account with an agent that could do anything gets dollar limits and a stop card in one transaction",
    txHash: attached.txHash,
    account: accountId,
    owner: owner.publicKey(),
    stranger: stranger.publicKey(),
    source: JSON.parse(fs.readFileSync(path.join(OZ_DIR, "source.json"), "utf8")),
    paidStranger,
    sameAgain,
    paidListed,
    overLimit,
    stopTxHash: stop.txHash,
    stopped,
    reopenTxHash: reopen.txHash,
    paidAgain,
  });
});

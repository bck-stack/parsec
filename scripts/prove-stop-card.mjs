// Proof #18: a card with a secret on it stops contracts, whoever holds it and whoever wrote them.
//
//   1. Two Parsec wallets on a switch with a stop card. The owner has approved one payment above the
//      limit, which is still open.
//   2. A stranger's account shows the secret of the card. Both wallets are refused.
//   3. The owner goes on with a new card. The payment that was approved before the stop is void.
//   4. An OpenZeppelin smart account and a small contract that uses none of Parsec's code
//      (examples/drip) have cards of their own on the same `parsec-stop-card` contract. The same
//      happens to them.
//
// Writes `proofs.stopCard` to deployments/testnet.json.
//
// Usage: node scripts/build-contracts.mjs && node scripts/prove-stop-card.mjs [--wasm-dir <dir>]
import fs from "node:fs";
import path from "node:path";
import { address, assert, bytes32, explorer, i128, newSecret, openKit, raisedBy, run, saveProof, sha256Hex, struct } from "./lib/proof-kit.mjs";
import { StellarSdk, cardPolicyParams } from "../packages/sdk/dist/index.js";

const VAULT_FLEET_LOCKED = 24;
const PER_TX_CAP = 13;
const CARD_STOPPED = 3;
const DRIP_STOPPED = 2;
/** Above the $0.05 limit of these wallets at any price of XLM over $0.025. */
const BIG_PAYMENT = 20_000_000n;

const dirArg = process.argv.indexOf("--wasm-dir");
const WASM_DIR = dirArg > 0 ? path.resolve(process.argv[dirArg + 1]) : path.resolve(import.meta.dirname, "../target/ledger");

run(async () => {
  const kit = await openKit();
  const { stopCardId, xlmSacId, merchant } = kit;
  const stop = async (holder, owner, secret) => kit.submit(kit.call(stopCardId, "stop", [address(owner), bytes32(secret)]), holder);
  const holder = await kit.stranger();

  // 1. Two wallets, one card, one payment approved in advance.
  const paper = newSecret();
  const killSwitch = { ...kit.fresh(), cardHashHex: sha256Hex(paper) };
  const limits = { perTxUsd: 0.05, dailyUsd: 0.5 };
  const wallets = [await kit.openWallet(killSwitch, limits), await kit.openWallet({ contractId: killSwitch.contractId }, limits)];
  const paidBefore = [];
  for (const w of wallets) paidBefore.push(await kit.mustPay(w.pays, 100_000n));
  const approval = await kit.orderWallet(wallets[0], {
    type: "approve_payment",
    payment: { agent: wallets[0].agent.publicKey(), tokenId: xlmSacId, to: merchant, amountStroops: BIG_PAYMENT, validUntil: BigInt(Math.floor(Date.now() / 1000) + 3600) },
  });
  console.log(`Two wallets on switch ${killSwitch.contractId}; ${BIG_PAYMENT} stroops approved: ${approval.txHash}`);

  // 2. A stranger shows the card.
  const used = await stop(holder, killSwitch.contractId, paper);
  console.log(`Card used by ${holder.publicKey()} in ledger ${used.ledger}: ${used.txHash}`);
  const refused = [];
  for (const w of wallets) refused.push(await kit.mustRefuse(w.pays, w.contractId, VAULT_FLEET_LOCKED, 100_000n));

  // 3. Only the owner opens again, with a new card, and what was approved before is gone.
  const resume = await kit.orderSwitch(killSwitch.contractId, 0n, { type: "resume_all", newCardHashHex: sha256Hex(newSecret()) }, { cancelPendingOn: wallets.map((w) => w.contractId) });
  const oldApproval = await kit.mustRefuse(wallets[0].pays, wallets[0].contractId, PER_TX_CAP, BIG_PAYMENT);
  const paidAfterResume = await kit.mustPay(wallets[0].pays, 100_000n);
  console.log(`Resumed ${resume.txHash}, the old approval refused ${oldApproval.txHash}, a small payment paid ${paidAfterResume}`);

  // 4. The same card contract for an account and a contract that know nothing of Parsec.
  const ozPaper = newSecret();
  const oz = await kit.openZeppelinAccount([[stopCardId, cardPolicyParams(sha256Hex(ozPaper))]]);
  const ozPaid = await oz.pay();
  const ozStop = await stop(holder, oz.contractId, ozPaper);
  const ozRefused = await oz.refused(stopCardId, CARD_STOPPED, "CardError::Stopped");
  const ozReopen = await oz.byOwner(stopCardId, "reopen", [address(oz.contractId), bytes32(sha256Hex(newSecret()))]);
  const ozPaidAgain = await oz.pay();
  console.log(`OpenZeppelin account ${oz.contractId}: stopped ${ozStop.txHash}, refused ${ozRefused.txHash}, reopened ${ozReopen.txHash}`);

  const dripPaper = newSecret();
  const plan = struct({ amount: i128(100_000n), every_secs: StellarSdk.nativeToScVal(0n, { type: "u64" }), stop_card: address(stopCardId), to: address(merchant), token: address(xlmSacId) });
  const drip = await kit.create(await kit.upload(fs.readFileSync(path.join(WASM_DIR, "drip_example.wasm"))), [plan, bytes32(sha256Hex(dripPaper))]);
  await kit.submit(kit.call(xlmSacId, "transfer", [address(kit.sponsor.publicKey()), address(drip.contractId), i128(10_000_000n)]));
  const pay = kit.call(drip.contractId, "pay", []);
  const dripTx = await kit.server.prepareTransaction(await kit.build(pay));
  const dripData = dripTx.toEnvelope().v1.tx.ext.sorobanData;
  const dripPaid = await kit.send(dripTx);
  const dripStop = await stop(holder, drip.contractId, dripPaper);
  const dripFailed = await kit.send(await kit.build(pay, dripData), "FAILED");
  assert(raisedBy(dripFailed.events, drip.contractId).includes(DRIP_STOPPED), "the drip was not stopped by its card");
  console.log(`Drip ${drip.contractId}: paid ${dripPaid.txHash}, stopped ${dripStop.txHash}, refused ${dripFailed.txHash}`);

  saveProof("stopCard", {
    label: "Proof #18: a stop card, shown by a stranger, stops Parsec wallets, an OpenZeppelin smart account and a small contract",
    txHash: used.txHash,
    ledger: used.ledger,
    usedBy: holder.publicKey(),
    killSwitchId: killSwitch.contractId,
    wallets: wallets.map(({ contractId }) => ({ contractId })),
    paidBefore,
    approvalTxHash: approval.txHash,
    refused,
    resumeTxHash: resume.txHash,
    oldApprovalRefused: oldApproval,
    paidAfterResume,
    openZeppelinAccount: { contractId: oz.contractId, source: oz.source, paid: ozPaid, stopTxHash: ozStop.txHash, refused: ozRefused, reopenTxHash: ozReopen.txHash, paidAgain: ozPaidAgain },
    drip: { contractId: drip.contractId, paid: dripPaid.txHash, stopTxHash: dripStop.txHash, refused: { txHash: dripFailed.txHash, explorerUrl: explorer(dripFailed.txHash), contractError: "#2 DripError::Stopped" } },
  });
});

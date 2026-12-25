// Proof #16: one ML-DSA-65 signature stops every agent of an owner, whoever built the account.
//
//   1. parsec-batch opens a kill switch and a Parsec wallet in one transaction, then a second wallet
//      on the same switch.
//   2. An OpenZeppelin smart account attaches the switch as a policy to the rule its agent signs under.
//      Its Wasm is the example of stellar-contracts, built from an unmodified checkout.
//   3. All three agents pay the merchant.
//   4. The owner signs `pq_freeze_all` once. All three payments are refused, each as a FAILED
//      transaction anyone can look up.
//   5. The owner signs `pq_resume_all`, and the OpenZeppelin account pays again.
//
// The proof is written to deployments/testnet.json as `proofs.killSwitch`.
//
// Usage: node scripts/prove-kill-switch.mjs
import { StellarSdk } from "../packages/sdk/dist/index.js";
import { openKit, run, saveProof } from "./lib/proof-kit.mjs";

/** SwitchError::Frozen, and TreasuryError::FleetLockedDown of a vault that follows a switch. */
const SWITCH_FROZEN = 4;
const VAULT_FLEET_LOCKED = 24;

run(async () => {
  const kit = await openKit();
  const killSwitch = kit.fresh();
  const wallets = [await kit.openWallet(killSwitch), await kit.openWallet({ contractId: killSwitch.contractId })];
  wallets.forEach((w, i) => console.log(`Wallet ${i + 1} ${w.contractId} opened: ${w.openTxHash}`));
  const oz = await kit.openZeppelinAccount([[killSwitch.contractId, StellarSdk.xdr.ScVal.scvVoid()]]);
  console.log(`OpenZeppelin account ${oz.contractId}, the switch is a policy of its agent's rule: ${oz.txHash}`);

  const paidBefore = [];
  for (const w of wallets) paidBefore.push(await kit.mustPay(w.pays));
  paidBefore.push(await oz.pay());
  console.log(`All three paid: ${paidBefore.join(", ")}`);

  const freeze = await kit.orderSwitch(killSwitch.contractId, 0n, { type: "freeze_all" });
  console.log(`pq_freeze_all in ledger ${freeze.ledger}: ${freeze.txHash}`);
  const refused = [];
  for (const w of wallets) refused.push(await kit.mustRefuse(w.pays, w.contractId, VAULT_FLEET_LOCKED));
  refused.push(await oz.refused(killSwitch.contractId, SWITCH_FROZEN, "SwitchError::Frozen"));
  console.log(`All three refused: ${refused.map((r) => r.txHash).join(", ")}`);

  const resume = await kit.orderSwitch(killSwitch.contractId, 1n, { type: "resume_all" });
  const paidAfterResume = await oz.pay();
  console.log(`pq_resume_all ${resume.txHash}, the OpenZeppelin account pays again: ${paidAfterResume}`);

  saveProof("killSwitch", {
    label: "Proof #16: one ML-DSA-65 signature stops two Parsec wallets and an OpenZeppelin smart account",
    txHash: freeze.txHash,
    ledger: freeze.ledger,
    killSwitchId: killSwitch.contractId,
    wallets: wallets.map(({ contractId, openTxHash }) => ({ contractId, openTxHash })),
    openZeppelinAccount: { contractId: oz.contractId, deployTxHash: oz.txHash, source: oz.source },
    paidBefore,
    refused,
    resumeTxHash: resume.txHash,
    paidAfterResume,
  });
});

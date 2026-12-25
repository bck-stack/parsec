// Proof #22: an agent pays within limits that nobody else can read.
//
//   1. A wallet opens with hidden limits: $0.05 per payment, $0.50 per day, two payees. The ledger holds
//      one hash, an empty list and zeros.
//   2. The agent proves with zero knowledge that the merchant is on the list and that this payment is
//      within the limits. `parsec-hidden-limits` checks the Groth16 proof, and the agent pays.
//   3. A payment above what was shown is refused.
//   4. The same proof with higher limits written next to it is refused by the verifier.
//
// Writes `proofs.hiddenLimits` to deployments/testnet.json.
//
// Usage: node scripts/prove-hidden-limits.mjs
import crypto from "node:crypto";
import { StellarSdk, hiddenLimitsRoot, showLimitsArgs } from "../packages/sdk/dist/index.js";
import { proveHiddenLimits, showHiddenLimits } from "../packages/sdk/dist/prover.js";
import { assert, explorer, openKit, raisedBy, run, saveProof } from "./lib/proof-kit.mjs";

const PER_TX_CAP = 13;
const INVALID_PROOF = 1;
const SMALL = 100_000n;

run(async () => {
  const kit = await openKit();
  const { hiddenLimitsId } = kit.deploy.contracts;
  const limits = {
    recipients: [kit.merchant, StellarSdk.Keypair.random().publicKey()],
    perPaymentUsdE7: 500_000n,
    perDayUsdE7: 5_000_000n,
    salt: BigInt(`0x${crypto.randomBytes(31).toString("hex")}`),
  };
  const rootHex = hiddenLimitsRoot(limits);
  const wallet = await kit.openWallet(kit.fresh(), { hiddenRootHex: rootHex });
  console.log(`Wallet ${wallet.contractId} with hidden limits ${rootHex}: ${wallet.openTxHash}`);
  // The agent shows its limits from an account of its own.
  assert((await fetch(`https://friendbot.stellar.org/?addr=${wallet.agent.publicKey()}`)).ok, "Friendbot did not fund the agent's account");

  const started = Date.now();
  const shown = await showHiddenLimits({
    vaultId: wallet.contractId,
    agentSecret: wallet.agent.secret(),
    limits,
    transfer: { asset: kit.xlmSacId, payTo: kit.merchant, amount: String(SMALL) },
    rpcUrl: kit.rpcUrl,
    networkPassphrase: kit.networkPassphrase,
  });
  console.log(`Shown in ${Date.now() - started} ms: ${shown.txHash}, up to ${shown.shown.perPaymentUsdE7} e7 dollars`);
  const paid = await kit.mustPay(wallet.pays, SMALL);
  const refused = await kit.mustRefuse(wallet.pays, wallet.contractId, PER_TX_CAP, SMALL * 3n);
  console.log(`Paid ${paid}, above what was shown refused ${refused.txHash}`);

  // The proof as it is, and then once more with ten times the limits it proves.
  const proof = await proveHiddenLimits(limits, kit.merchant, shown.shown);
  const show = (values) => kit.call(hiddenLimitsId, "show", showLimitsArgs(rootHex, kit.merchant, values, proof));
  const good = await kit.server.prepareTransaction(await kit.build(show(shown.shown)));
  const again = await kit.send(good);
  const more = { perPaymentUsdE7: shown.shown.perPaymentUsdE7 * 10n, perDayUsdE7: shown.shown.perDayUsdE7 * 10n };
  const forged = await kit.send(await kit.build(show(more), good.toEnvelope().v1.tx.ext.sorobanData), "FAILED");
  const codes = raisedBy(forged.events, hiddenLimitsId);
  assert(codes.includes(INVALID_PROOF), `the forged limits were not refused with #${INVALID_PROOF}: ${JSON.stringify(codes)}`);
  console.log(`The proof is valid ${again.txHash}, with other numbers it is not ${forged.txHash}`);

  saveProof("hiddenLimits", {
    label: "Proof #22: an agent pays within limits that only a zero-knowledge proof shows",
    txHash: shown.txHash,
    wallet: wallet.contractId,
    agent: wallet.agent.publicKey(),
    openTxHash: wallet.openTxHash,
    rootHex,
    shown: { perPaymentUsd: Number(shown.shown.perPaymentUsdE7) / 1e7, perDayUsd: Number(shown.shown.perDayUsdE7) / 1e7 },
    paid,
    refused,
    forged: { txHash: forged.txHash, explorerUrl: explorer(forged.txHash), contractError: "#1 HiddenLimitsError::InvalidProof" },
  });
});

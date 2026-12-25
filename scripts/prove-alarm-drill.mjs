// Proof #23: a signature that nobody should be able to make stops every wallet at once.
//
// The alarm of `parsec-stop-card` waits for a signature of two keys that nobody has. This is the drill:
// the same code, deployed with keys that everybody has.
//
//   1. A wallet opens whose switch has its stop card on the drill contract, and its agent pays.
//   2. A stranger signs with the drill key and raises the alarm. The wallet is refused.
//   3. The drill falls quiet after a fixed number of ledgers, and the wallet pays again.
//   4. The same signature does nothing on the contract that is in earnest.
//
// Writes `proofs.alarmDrill`, and the wallet as `alarmDrill` for the page /?view=alarm, to
// deployments/testnet.json.
//
// Usage: node scripts/prove-alarm-drill.mjs
import fs from "node:fs";
import path from "node:path";
import { raiseAlarmArgs, signDrill } from "../packages/sdk/dist/index.js";
import { assert, newSecret, openKit, run, saveProof, sha256Hex } from "./lib/proof-kit.mjs";

const VAULT_FLEET_LOCKED = 24;
const SMALL = 100_000n;
const DEPLOY_PATH = path.resolve(import.meta.dirname, "../deployments/testnet.json");

run(async () => {
  const { drillStopCardId, stopCardId } = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8")).contracts;
  const kit = await openKit({ stopCardId: drillStopCardId });
  const killSwitch = { ...kit.fresh(), cardHashHex: sha256Hex(newSecret()) };
  // The page shows this wallet for as long as the deployment lives.
  const wallet = await kit.openWallet(killSwitch, { perTxUsd: 0.05, dailyUsd: 0.5, days: 365 });
  const paidBefore = await kit.mustPay(wallet.pays, SMALL);
  console.log(`Wallet ${wallet.contractId} opened ${wallet.openTxHash}, paid ${paidBefore}`);

  const finder = await kit.stranger();
  const sign = (contractId) =>
    raiseAlarmArgs({ method: "Ed25519", signature: signDrill({ networkPassphrase: kit.networkPassphrase, contractId, finder: finder.publicKey() }), finder: finder.publicKey(), rewards: [] });
  const raised = await kit.submit(kit.call(drillStopCardId, "raise_alarm", sign(drillStopCardId)), finder);
  const refused = await kit.mustRefuse(wallet.pays, wallet.contractId, VAULT_FLEET_LOCKED, SMALL);
  console.log(`Alarm raised by ${finder.publicKey()} in ledger ${raised.ledger}: ${raised.txHash}, refused ${refused.txHash}`);

  const inEarnest = await kit.server.simulateTransaction(await kit.build(kit.call(stopCardId, "raise_alarm", sign(stopCardId)), undefined, finder));
  assert(inEarnest.error, "the drill key raised the alarm that is in earnest");

  const { drillLedgers } = await kit.relay.readAlarm(drillStopCardId);
  while ((await kit.server.getLatestLedger()).sequence <= raised.ledger + drillLedgers + 1) await new Promise((r) => setTimeout(r, 5_000));
  const paidAfter = await kit.mustPay(wallet.pays, SMALL);
  console.log(`Quiet after ${drillLedgers} ledgers, paid again ${paidAfter}`);

  saveProof("alarmDrill", {
    label: "Proof #23: a drill of the signature alarm, raised by a stranger, stops a wallet and falls quiet again",
    txHash: raised.txHash,
    ledger: raised.ledger,
    stopCardId: drillStopCardId,
    finder: finder.publicKey(),
    drillLedgers,
    wallet: wallet.contractId,
    openTxHash: wallet.openTxHash,
    paidBefore,
    refused,
    paidAfter,
  });
  const doc = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  doc.alarmDrill = { stopCardId: drillStopCardId, killSwitchId: killSwitch.contractId, vaultId: wallet.contractId, agent: wallet.agent.publicKey(), payee: kit.merchant };
  fs.writeFileSync(DEPLOY_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
});

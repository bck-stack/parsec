// Proof #25: three wallets of one owner, their shared switch and its stop card, open in one transaction.
//
// Each agent then pays from its own wallet. Writes `proofs.threeWallets` to deployments/testnet.json.
//
// Usage: node scripts/prove-three-wallets.mjs
import { newSecret, openKit, run, saveProof, sha256Hex } from "./lib/proof-kit.mjs";

run(async () => {
  const kit = await openKit();
  const killSwitch = { ...kit.fresh(), cardHashHex: sha256Hex(newSecret()) };
  const started = Date.now();
  const wallets = await kit.openWallets(killSwitch, [{ perTxUsd: 0.5 }, { perTxUsd: 0.25 }, { perTxUsd: 0.1 }]);
  const seconds = (Date.now() - started) / 1000;
  const { openTxHash } = wallets[0];
  const { ledger } = await kit.server.getTransaction(openTxHash);
  console.log(`Three wallets on switch ${killSwitch.contractId} in ${seconds.toFixed(1)} s: ${openTxHash}`);
  const paid = [];
  for (const w of wallets) paid.push(await kit.mustPay(w.pays, 100_000n));
  saveProof("threeWallets", {
    label: "Proof #25: three wallets, their switch and its stop card open in one transaction",
    txHash: openTxHash,
    ledger,
    killSwitchId: killSwitch.contractId,
    wallets: wallets.map(({ contractId }) => ({ contractId })),
    paid,
  });
});

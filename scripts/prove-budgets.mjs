// Proof #19: separate wallets share one dollar cap.
// Proof #20: an agent gives a helper part of its budget, and both budgets hold.
// Proof #21: the key of an agent leaks, and whoever hands it in gets the reward.
//
//   #19  Two wallets on one switch, each allowed $0.50 a day, and a cap of $0.03 for both. The first
//        wallet pays. The second is refused although it has not spent a cent.
//   #20  An agent hires a helper with `set_helper`, without its owner. The helper pays, is refused
//        above its own limit, and is refused for good after the owner revokes the agent and lets it in
//        again.
//   #21  The savings set 1 XLM aside for a finder. Somebody signs "this key leaked" with the key, gets
//        the reward, and the key never pays again.
//
// Writes `proofs.sharedCap`, `proofs.helper` and `proofs.leakedKey` to deployments/testnet.json.
//
// Usage: node scripts/prove-budgets.mjs
import { StellarSdk, buildLeakReportMessage, setHelper } from "../packages/sdk/dist/index.js";
import { address, assert, openKit, run, saveProof } from "./lib/proof-kit.mjs";

const { Keypair, StrKey, scValToNative, xdr } = StellarSdk;
const SMALL = 100_000n;
const REVOKED = 9;
/** The answer to a key that was handed in: it is not a signer of the wallet any more. */
const NOT_A_SIGNER = 7;
const PER_TX_CAP = 13;
const SHARED_CAP = 30;
/** Asset key of the price guard. */
const XLM_ASSET = xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Other"), xdr.ScVal.scvSymbol("XLM")]);

run(async () => {
  const kit = await openKit();
  const view = async (contract, fn, args) => {
    const sim = await kit.server.simulateTransaction(await kit.build(kit.call(contract, fn, args)));
    return scValToNative(sim.result.retval);
  };
  const xlmUsd = Number((await view(kit.deploy.contracts.priceGuardId, "get_guarded_price_e7", [XLM_ASSET])).price_e7) / 1e7;
  const stroops = (usd) => BigInt(Math.floor((usd / xlmUsd) * 1e7));
  const limits = { perTxUsd: 0.05, dailyUsd: 0.5 };

  // #19
  const killSwitch = kit.fresh();
  const wallets = [await kit.openWallet(killSwitch, limits), await kit.openWallet({ contractId: killSwitch.contractId }, limits)];
  const cap = await kit.orderSwitch(killSwitch.contractId, 0n, { type: "set_shared_cap", capUsdE7: 300_000n, wallets: wallets.map((w) => w.contractId) });
  const capPaid = await kit.mustPay(wallets[0].pays, stroops(0.025));
  // A small payment first: the refused one touches the same ledger entries.
  const capPaidByOther = await kit.mustPay(wallets[1].pays, stroops(0.001));
  const capRefused = await kit.mustRefuse(wallets[1].pays, wallets[1].contractId, SHARED_CAP, stroops(0.02));
  console.log(`Shared cap ${cap.txHash}: ${capPaid} paid, ${capRefused.txHash} refused`);
  saveProof("sharedCap", {
    label: "Proof #19: two wallets under one $0.03 cap, the second refused for what the first spent",
    txHash: cap.txHash,
    ledger: cap.ledger,
    killSwitchId: killSwitch.contractId,
    capUsd: 0.03,
    wallets: wallets.map(({ contractId }) => ({ contractId })),
    paid: [capPaid, capPaidByOther],
    refused: capRefused,
  });
  await kit.orderSwitch(killSwitch.contractId, 1n, { type: "set_shared_cap", capUsdE7: null, wallets: [] });

  // #20
  const [boss] = wallets;
  const bossAgent = boss.agent.publicKey();
  assert((await fetch(`https://friendbot.stellar.org/?addr=${bossAgent}`)).ok, "Friendbot did not fund the agent's account");
  const helper = Keypair.random();
  const hired = await setHelper({
    vaultId: boss.contractId,
    agentSecret: boss.agent.secret(),
    budget: { helper: helper.publicKey(), perTxUsd: 0.01, dailyUsd: 0.02, expiresAt: BigInt(Math.floor(Date.now() / 1000) + 86_400) },
    rpcUrl: kit.rpcUrl,
    networkPassphrase: kit.networkPassphrase,
  });
  const helps = kit.payer(helper, boss.contractId);
  const spentOf = (who) => view(boss.contractId, "get_agent_daily_spend", [address(who)]);
  const before = await spentOf(bossAgent);
  const helperPaid = await kit.mustPay(helps, stroops(0.005));
  const [own, both] = [await spentOf(helper.publicKey()), await spentOf(bossAgent)];
  assert(own > 0n && both - before === own, `the payment was not counted for both: ${own} and ${both - before}`);
  const overLimit = await kit.mustRefuse(helps, boss.contractId, PER_TX_CAP, stroops(0.02));
  // The owner takes the agent out and lets it in again. The helper it hired stays out.
  const policy = { agent: bossAgent, dailyUsdCapE7: 5_000_000n, perTxUsdCapE7: 500_000n, minIntervalSecs: 0n, allowlist: [kit.merchant], expiresAt: BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400), keySigns: true };
  const revoked = await kit.orderWallet(boss, { type: "set_limits", policy: { ...policy, revoked: true } });
  await kit.orderWallet(boss, { type: "set_limits", policy: { ...policy, revoked: false } });
  const bossPaysAgain = await kit.mustPay(boss.pays, SMALL);
  const afterwards = await kit.mustRefuse(helps, boss.contractId, REVOKED, SMALL);
  console.log(`Helper hired ${hired.txHash}, paid ${helperPaid}, over its limit ${overLimit.txHash}, after the revocation ${afterwards.txHash}`);
  saveProof("helper", {
    label: "Proof #20: an agent shares its budget with a helper, and both limits hold",
    txHash: hired.txHash,
    wallet: boss.contractId,
    agent: bossAgent,
    helper: helper.publicKey(),
    helperPaid,
    overLimit,
    revokeTxHash: revoked.txHash,
    agentPaidAgain: bossPaysAgain,
    afterRevocation: afterwards,
  });

  // #21
  const leaky = wallets[1];
  const reward = await kit.orderWallet(leaky, { type: "leak_reward", agent: leaky.agent.publicKey(), tokenId: kit.xlmSacId, amountStroops: 10_000_000n });
  const finder = await kit.stranger();
  const message = buildLeakReportMessage({ networkPassphrase: kit.networkPassphrase, contractId: leaky.contractId, finder: finder.publicKey() });
  const report = await kit.submit(
    kit.call(leaky.contractId, "report_leaked_key", [xdr.ScVal.scvBytes(Buffer.from(StrKey.decodeEd25519PublicKey(leaky.agent.publicKey()))), address(finder.publicKey()), xdr.ScVal.scvBytes(Buffer.from(leaky.agent.sign(Buffer.from(message))))]),
    finder
  );
  const deadKey = await kit.mustRefuse(leaky.pays, leaky.contractId, NOT_A_SIGNER, SMALL);
  console.log(`Reward set ${reward.txHash}, key handed in ${report.txHash}, the key refused ${deadKey.txHash}`);
  saveProof("leakedKey", {
    label: "Proof #21: a leaked key hands itself in for a reward and never pays again",
    txHash: report.txHash,
    ledger: report.ledger,
    wallet: leaky.contractId,
    agent: leaky.agent.publicKey(),
    finder: finder.publicKey(),
    /** What the vault paid: the reward, less the share of its daily cap that the key had spent. */
    rewardStroops: String(scValToNative(report.returnValue).amount),
    rewardTxHash: reward.txHash,
    refused: deadKey,
  });
});

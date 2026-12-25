// Proof #14: an agent pays an x402 v2 resource straight from a Parsec vault on Stellar Testnet.
//
// Starts the Parsec API on a free local port, then plays the agent:
//   1. POST /api/x402/agent-service              -> 402 + PAYMENT-REQUIRED (0.05 XLM to the merchant)
//   2. sign SAC.transfer(vault, merchant, 0.05)  with the agent's own key and retry
//                                                -> 200 + PAYMENT-RESPONSE, settled by @x402/stellar
//   3. the same resource asking for 20 XLM       -> the vault refuses it on-chain (#13)
//   4. a payment to an attacker's address        -> the vault refuses it on-chain (#10)
//   5. the same payment again, built by the stock @x402/stellar client and settled by the public
//      facilitator of the x402 Foundation (x402.org), with no Parsec code in between
//   6. and once more from Vault Alpha, which takes its code from the fleet manager (CAP-85). The stock
//      client cannot sign for such an account yet, Parsec's own client can, and x402.org settles it
// Steps 3 and 4 are signed for real and sent to the facilitator too, which must refuse them. Then
// both are submitted anyway, so each refusal is a FAILED transaction anyone can look up.
//
// Needs PARSEC_FEE_PAYER_SECRET (facilitator fees) and PARSEC_AGENT_SECRET from the local .env.
// The proof is written to deployments/testnet.json as `proofs.x402AgentPayment`.
//
// Usage: node scripts/prove-x402-agent.mjs [--dry-run]   (dry run: everything except the payment)
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ParsecRpcClient, StellarSdk } from "../packages/sdk/dist/index.js";

const { Keypair } = StellarSdk;
const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const DRY_RUN = process.argv.includes("--dry-run");
/** 400 units x 0.05 XLM: far above the vault's $1 per-payment cap. */
const OVER_CAP_UNITS = 400;

const load = (rel) => import(pathToFileURL(path.join(ROOT, "apps/api/dist", rel)).href);

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function envSecret(name) {
  if (process.env[name]) return process.env[name];
  const file = path.join(ROOT, ".env");
  const line = fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`))
    : undefined;
  const value = line?.slice(name.length + 1).trim();
  assert(value, `${name} is not set (pnpm deploy:testnet writes it to .env)`);
  return value;
}

async function main() {
  process.chdir(ROOT);
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const { x402VaultId, xlmSacId } = deploy.contracts;
  const merchant = deploy.merchantPublicKey;
  assert(x402VaultId && merchant, "deployments/testnet.json has no x402 vault or merchant; run pnpm deploy:testnet");
  const agent = Keypair.fromSecret(envSecret("PARSEC_AGENT_SECRET"));
  assert(agent.publicKey() === deploy.agentPublicKey, "PARSEC_AGENT_SECRET is not the registered agent");
  process.env.PARSEC_FEE_PAYER_SECRET = envSecret("PARSEC_FEE_PAYER_SECRET");

  const { createApp } = await load("app.js");
  const { loadApiConfig } = await load("config.js");
  const { LiveStellarRelay } = await load("relay.js");
  const x402 = await load("x402.js");
  const { createRefusalRecorder } = await load("refusal.js");
  const config = loadApiConfig();
  const app = createApp({ config, relay: new LiveStellarRelay(config), telegramSender: null });
  const http = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  const endpoint = `http://127.0.0.1:${http.address().port}/api/x402/agent-service`;
  const client = new ParsecRpcClient({ rpcUrl: deploy.rpcUrl, networkPassphrase: deploy.networkPassphrase });

  const request = (body, header) =>
    fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json", ...(header ? { [x402.PAYMENT_SIGNATURE_HEADER]: header } : {}) },
      body: JSON.stringify(body),
    });
  const quote = async (units) => {
    const res = await request({ units });
    assert(res.status === 402, `expected HTTP 402, got ${res.status}`);
    return x402.decodePaymentRequiredHeader(res.headers.get(x402.PAYMENT_REQUIRED_HEADER));
  };
  const sign = (paymentRequired, requirements = paymentRequired.accepts[0]) =>
    x402.createParsecX402Payment({
      paymentRequired,
      requirements,
      vaultId: x402VaultId,
      agent,
      rpcUrl: deploy.rpcUrl,
      networkPassphrase: deploy.networkPassphrase,
    });
  const describe = (e) => `ContractError #${e.code} (${e.qualifiedName})`;

  try {
    // Refusals first: they change nothing on-chain.
    const bigQuote = await quote(OVER_CAP_UNITS);
    const big = await sign(bigQuote);
    assert(!big.preflight.ok && big.preflight.contractError?.code === 13, `20 XLM was not refused with #13: ${JSON.stringify(big.preflight)}`);
    const bigRes = await request({ units: OVER_CAP_UNITS }, big.header);
    const bigBody = await bigRes.json();
    assert(bigRes.status === 402 && bigBody.blockedOnChain === true, `facilitator accepted the 20 XLM payment (HTTP ${bigRes.status})`);
    console.log(`20 XLM request: vault ${describe(big.preflight.contractError)}, facilitator HTTP 402 ${bigBody.error}`);

    const smallQuote = await quote(1);
    // A funded account: a transfer to a missing one already fails inside the XLM contract.
    const attacker = Keypair.random().publicKey();
    const funded = await fetch(`https://friendbot.stellar.org/?addr=${attacker}`);
    assert(funded.ok, `Friendbot could not fund the attacker account: HTTP ${funded.status}`);
    const redirected = { ...smallQuote.accepts[0], payTo: attacker };
    const theft = await sign({ ...smallQuote, accepts: [redirected] }, redirected);
    assert(!theft.preflight.ok && theft.preflight.contractError?.code === 10, `attacker payee was not refused with #10: ${JSON.stringify(theft.preflight)}`);
    const facilitator = x402.createParsecX402Facilitator({
      feePayerSecret: process.env.PARSEC_FEE_PAYER_SECRET,
      rpcUrl: deploy.rpcUrl,
      networkPassphrase: deploy.networkPassphrase,
    });
    const theftVerdict = await facilitator.verify(theft.payload, redirected);
    assert(theftVerdict.isValid === false, "facilitator accepted a payment to the attacker");
    console.log(`Attacker payee: vault ${describe(theft.preflight.contractError)}, facilitator ${theftVerdict.invalidReason}`);

    const before = await client.getBucketBalances(x402VaultId, xlmSacId);
    const paid = await sign(smallQuote);
    assert(paid.preflight.ok, `0.05 XLM payment refused: ${JSON.stringify(paid.preflight)}`);
    if (DRY_RUN) {
      console.log("Dry run: the 0.05 XLM payment passes the vault's __check_auth; nothing was submitted.");
      return;
    }
    const res = await request({ units: 1 }, paid.header);
    const body = await res.json();
    assert(res.status === 200, `payment was not settled: HTTP ${res.status} ${JSON.stringify(body).slice(0, 500)}`);
    const receipt = x402.decodePaymentResponseHeader(res.headers.get(x402.PAYMENT_RESPONSE_HEADER));
    assert(receipt.success && receipt.transaction === body.payment.txHash, "PAYMENT-RESPONSE does not match the body");
    const tx = await client.server.getTransaction(receipt.transaction);
    assert(tx.status === "SUCCESS", `settlement ${receipt.transaction} is ${tx.status}`);
    const after = await client.getBucketBalances(x402VaultId, xlmSacId);
    const amount = BigInt(smallQuote.accepts[0].amount);
    assert(BigInt(before.agent_hot) - BigInt(after.agent_hot) === amount, `AgentHot moved ${before.agent_hot} -> ${after.agent_hot}`);
    assert(
      String(before.cold_pq) === String(after.cold_pq) && String(before.tax_reserve) === String(after.tax_reserve),
      "ColdPq or TaxReserve changed"
    );

    const viaPublic = await x402.payThroughPublicFacilitator({
      requirements: smallQuote.accepts[0],
      resourceUrl: smallQuote.resource.url,
      vaultId: x402VaultId,
      agentSecret: agent.secret(),
      rpcUrl: deploy.rpcUrl,
    });
    assert(viaPublic.success, `x402.org did not settle: ${JSON.stringify(viaPublic)}`);
    const publicTx = await client.server.getTransaction(viaPublic.transaction);
    assert(publicTx.status === "SUCCESS", `public settlement ${viaPublic.transaction} is ${publicTx.status}`);
    console.log(`Settled by ${x402.PUBLIC_FACILITATOR_URL}: ${viaPublic.transaction}`);

    const [fleetVaultId] = deploy.contracts.treasuryVaults;
    const fromFleet = await x402.createParsecX402Payment({
      paymentRequired: smallQuote,
      requirements: smallQuote.accepts[0],
      vaultId: fleetVaultId,
      agent,
      rpcUrl: deploy.rpcUrl,
      networkPassphrase: deploy.networkPassphrase,
    });
    assert(fromFleet.preflight.ok, `the fleet vault refused 0.05 XLM: ${JSON.stringify(fromFleet.preflight)}`);
    const fleetSettled = await x402.settleElsewhere(fromFleet.payload, smallQuote.accepts[0]);
    assert(fleetSettled.success, `x402.org did not settle for the fleet vault: ${JSON.stringify(fleetSettled)}`);
    console.log(`From a fleet vault, settled there too: ${fleetSettled.transaction}`);

    const refusals = createRefusalRecorder({
      feePayerSecret: process.env.PARSEC_FEE_PAYER_SECRET,
      rpcUrl: deploy.rpcUrl,
      networkPassphrase: deploy.networkPassphrase,
      submit: (job) => job(),
    });
    refusals.remember(x402VaultId, paid.payload.payload.transaction);
    const onLedger = async (payment, code) => {
      const r = await refusals.record({ vaultId: x402VaultId, agent: agent.publicKey(), transactionXdr: payment.payload.payload.transaction, probe: async () => null });
      assert(r && r.errorCode === code, `expected a FAILED transaction with #${code}, got ${JSON.stringify(r)}`);
      console.log(`Refused on the ledger with #${code}: ${r.txHash}`);
      return { txHash: r.txHash, explorerUrl: r.explorerUrl };
    };
    // Signed again: the first signatures may have run out by now.
    const overCapTx = await onLedger(await sign(bigQuote), 13);
    const attackerTx = await onLedger(await sign({ ...smallQuote, accepts: [redirected] }, redirected), 10);

    const proof = {
      label: "Proof #14: x402 v2 payment (exact, stellar:testnet) from a Parsec vault, signed by its agent and settled by @x402/stellar",
      txHash: receipt.transaction,
      explorerUrl: `https://stellar.expert/explorer/testnet/tx/${receipt.transaction}`,
      timestamp: new Date().toISOString(),
      ledger: tx.ledger,
      payer: x402VaultId,
      payTo: merchant,
      signer: agent.publicKey(),
      amountStroops: amount.toString(),
      agentHotBeforeStroops: String(before.agent_hot),
      agentHotAfterStroops: String(after.agent_hot),
      coldPqStroops: String(after.cold_pq),
      taxReserveStroops: String(after.tax_reserve),
      publicFacilitator: {
        url: x402.PUBLIC_FACILITATOR_URL,
        txHash: viaPublic.transaction,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${viaPublic.transaction}`,
        amountStroops: smallQuote.accepts[0].amount,
      },
      fleetVault: {
        payer: fleetVaultId,
        txHash: fleetSettled.transaction,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${fleetSettled.transaction}`,
        amountStroops: smallQuote.accepts[0].amount,
      },
      blocked: {
        overCap: {
          amountStroops: bigQuote.accepts[0].amount,
          payTo: merchant,
          contractError: describe(big.preflight.contractError),
          facilitatorReason: bigBody.error,
          ...overCapTx,
        },
        attackerPayTo: {
          amountStroops: redirected.amount,
          payTo: attacker,
          contractError: describe(theft.preflight.contractError),
          facilitatorReason: theftVerdict.invalidReason,
          ...attackerTx,
        },
      },
    };
    const doc = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
    doc.proofs.x402AgentPayment = proof;
    doc.recentTxs = [
      { label: proof.label, txHash: proof.txHash, explorerUrl: proof.explorerUrl, timestamp: proof.timestamp },
      ...(doc.recentTxs ?? []),
    ];
    fs.writeFileSync(DEPLOY_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
    console.log(`Paid 0.05 XLM: ${proof.txHash}, AgentHot ${proof.agentHotBeforeStroops} -> ${proof.agentHotAfterStroops}`);
  } finally {
    http.close();
    http.closeAllConnections?.();
  }
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  }
);

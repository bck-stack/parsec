// Proof #17: the hosted agent buys from two x402 sellers that have nothing to do with Parsec.
//
// Each seller answers 402 with its own price in USDC, the agent signs `SAC.transfer(vault, seller)`,
// and the seller's own facilitator checks the vault's `__check_auth` and settles. Parsec runs no code
// on that side. Writes deployments/testnet.json `proofs.outsideSellers`.
//
// Needs PARSEC_FEE_PAYER_SECRET from the local .env (the hosted agent's key derives from it).
//
// Usage: node scripts/prove-outside-sellers.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ParsecRpcClient, buyWithVault } from "../packages/sdk/dist/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const { deriveServerKeypair } = await import(pathToFileURL(path.join(ROOT, "apps/api/dist/server-keys.js")).href);

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

const doc = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
const secret = process.env.PARSEC_FEE_PAYER_SECRET ?? /^PARSEC_FEE_PAYER_SECRET=(.+)$/m.exec(fs.readFileSync(path.join(ROOT, ".env"), "utf8"))?.[1]?.trim();
assert(secret, "PARSEC_FEE_PAYER_SECRET is not set");
const agent = deriveServerKeypair(secret, "x402-agent");
assert(agent.publicKey() === doc.hostedAgentPublicKey, "this secret does not hold the registered hosted agent");
const { x402VaultId: vaultId, usdcSacId } = doc.contracts;
const { rpcUrl, networkPassphrase } = doc;
const client = new ParsecRpcClient({ rpcUrl, networkPassphrase });

const purchases = [];
for (const seller of doc.foreignSellers) {
  const before = BigInt((await client.getBucketBalances(vaultId, usdcSacId)).agent_hot);
  const got = await buyWithVault({ url: seller.url, vaultId, agentSecret: agent.secret(), rpcUrl, networkPassphrase, maxAmount: 1_000_000n });
  assert(got.status === 200 && got.payment?.txHash, `${seller.name} did not deliver: HTTP ${got.status} ${got.body.slice(0, 200)}`);
  const tx = await client.server.pollTransaction(got.payment.txHash, { attempts: 20 });
  assert(tx.status === "SUCCESS", `${got.payment.txHash} is ${tx.status}`);
  const after = BigInt((await client.getBucketBalances(vaultId, usdcSacId)).agent_hot);
  assert(before - after === BigInt(got.payment.amount), `AgentHot moved ${before} -> ${after}, the price was ${got.payment.amount}`);
  purchases.push({
    seller: seller.name,
    url: seller.url,
    payTo: got.payment.payTo,
    amountStroops: got.payment.amount,
    asset: "USDC",
    txHash: got.payment.txHash,
    explorerUrl: `https://stellar.expert/explorer/testnet/tx/${got.payment.txHash}`,
    ledger: tx.ledger,
  });
  console.log(`${seller.name}: ${Number(got.payment.amount) / 1e7} USDC, ${got.payment.txHash}`);
}
const label = "Proof #17: a Parsec vault buys from two outside x402 sellers through their own facilitators";
const timestamp = new Date().toISOString();
doc.proofs.outsideSellers = { label, txHash: purchases[0].txHash, explorerUrl: purchases[0].explorerUrl, timestamp, payer: vaultId, signer: agent.publicKey(), purchases };
doc.recentTxs = [{ label, txHash: purchases[0].txHash, explorerUrl: purchases[0].explorerUrl, timestamp }, ...(doc.recentTxs ?? [])];
fs.writeFileSync(DEPLOY_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
process.exit(0);

// Registers the two hot keys the hosted API derives from its server secret on an existing deployment:
//   1. the live agent's CAP-71 key on its fleet vault (guardian-signed AgentPolicy: $1/tx, $5/day, one payee)
//   2. a new MPP channel whose voucher signer is the derived channel key
// A key that is already registered is left alone. Run it on the operator's machine: it needs
// PARSEC_VAULT_GUARDIAN_SEED_HEX and PARSEC_FEE_PAYER_SECRET from the local .env. Build the API first.
//
// Usage: node scripts/register-hosted-keys.mjs
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ParsecRpcClient, StellarSdk, generatePqKeypair, hexToBytes } from "../packages/sdk/dist/index.js";
import { openChannel, registerAgent } from "./lib/hosted-keys.mjs";

const { Contract, Keypair, TransactionBuilder, rpc } = StellarSdk;
const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");

function envValue(name) {
  const file = path.join(ROOT, ".env");
  const line = fs.existsSync(file) ? fs.readFileSync(file, "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`)) : undefined;
  const value = process.env[name] ?? line?.slice(name.length + 1).trim();
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const { deriveServerKeypair } = await import(pathToFileURL(path.join(ROOT, "apps/api/dist/server-keys.js")).href);
const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
const secret = envValue("PARSEC_FEE_PAYER_SECRET");
const feePayer = Keypair.fromSecret(secret);
const vaultKp = generatePqKeypair("ml-dsa-65", hexToBytes(envValue("PARSEC_VAULT_GUARDIAN_SEED_HEX")));
const server = new rpc.Server(deploy.rpcUrl);
const client = new ParsecRpcClient({ rpcUrl: deploy.rpcUrl, networkPassphrase: deploy.networkPassphrase });

async function invoke(contractId, method, args) {
  const account = await server.getAccount(feePayer.publicKey());
  const built = new TransactionBuilder(account, { fee: "100000", networkPassphrase: deploy.networkPassphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const tx = await server.prepareTransaction(built);
  tx.sign(feePayer);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error(`${method} was not accepted: ${JSON.stringify(sent.errorResult)}`);
  const res = await server.pollTransaction(sent.hash, { attempts: 30, sleepStrategy: () => 1_000 });
  if (res.status !== "SUCCESS") throw new Error(`${method} ${sent.hash}: ${res.status}`);
  return { txHash: sent.hash, res };
}
const save = (label, txHash) => {
  deploy.recentTxs.push({ label, txHash, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${txHash}`, timestamp: new Date().toISOString() });
  fs.writeFileSync(DEPLOY_PATH, `${JSON.stringify(deploy, null, 2)}\n`, "utf8");
  console.log(`${label}: ${txHash}`);
};

const agent = deriveServerKeypair(secret, "x402-agent").publicKey();
// The host checks a G... signature against the account's signers, so the account has to exist
// (without it every delegated payment fails with Error(Auth, InvalidAction)). It never needs funds.
if (!(await server.getAccount(agent).catch(() => null))) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${agent}`);
  if (!res.ok) throw new Error(`Friendbot could not create ${agent}: HTTP ${res.status}`);
  console.log(`Created account ${agent}`);
}
if (deploy.hostedAgentPublicKey === agent) {
  console.log(`Live agent ${agent} is already registered`);
} else {
  const { txHash } = await registerAgent({
    sdk: StellarSdk,
    invoke,
    client,
    vaultKp,
    networkPassphrase: deploy.networkPassphrase,
    vaultId: deploy.contracts.liveVaultId,
    agent,
    payee: deploy.merchantPublicKey,
  });
  deploy.hostedAgentPublicKey = agent;
  save("pq_set_agent_policy (hosted live agent on its fleet vault, $1/tx, $5/day, allowlist = merchant)", txHash);
}

const channelKey = deriveServerKeypair(secret, "mpp-channel");
const channelPkHex = Buffer.from(channelKey.rawPublicKey()).toString("hex");
if (deploy.mppCommitmentPkHex === channelPkHex) {
  console.log(`Channel #${deploy.activeChannelId} already uses the derived signer`);
} else {
  const opened = await openChannel({
    sdk: StellarSdk,
    invoke,
    vaultKp,
    channelId: deploy.contracts.channelId,
    sponsor: feePayer.publicKey(),
    recipientMuxed: deploy.sampleMuxedAddress,
    xlmSacId: deploy.contracts.xlmSacId,
    commitmentPk: channelKey.rawPublicKey(),
  });
  deploy.activeChannelId = opened.id;
  deploy.mppCommitmentPkHex = channelPkHex;
  save(`open_channel #${opened.id} (voucher signer derived from the server secret)`, opened.txHash);
}

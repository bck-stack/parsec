import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  ParsecRpcClient,
  StellarSdk,
  authorizeEntry,
  buildPqSignatureScVal,
  extractCpuInstructions,
  generatePqKeypair,
  hexToBytes,
  signPqAction,
} from "../packages/sdk/dist/index.js";

const {
  Address,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  hash: sha256,
  nativeToScVal,
  rpc,
  xdr,
} = StellarSdk;

const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const ENV_PATH = path.join(ROOT, ".env");

function readEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    const k = trimmed.slice(0, eq).trim();
    const v = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    out[k] = v;
  }
  return out;
}

function getStellarCliSecret(alias = "parsec-dev") {
  const cargoBin = path.join(process.env.USERPROFILE || "", ".cargo", "bin");
  const env = { ...process.env, PATH: `${cargoBin}${path.delimiter}${process.env.PATH || ""}` };
  for (const k of Object.keys(env)) {
    if (k.startsWith("STELLAR_")) delete env[k];
  }
  return execFileSync("stellar", ["keys", "secret", alias], {
    cwd: os.tmpdir(),
    encoding: "utf8",
    env,
  }).trim();
}

async function main() {
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const localEnv = readEnvFile(ENV_PATH);
  const secret =
    process.env.PARSEC_FEE_PAYER_SECRET ||
    localEnv.PARSEC_FEE_PAYER_SECRET ||
    getStellarCliSecret("parsec-dev");

  const sponsor = Keypair.fromSecret(secret);
  // The vault custody guardian seed is private and offline: deploy-testnet.mjs writes it only to
  // the gitignored .env (never to the hosted API). The legacy single-key name is a fallback for
  // deployments made before the fleet and vault guardians were separated.
  const guardianSeedHex =
    process.env.PARSEC_VAULT_GUARDIAN_SEED_HEX ||
    localEnv.PARSEC_VAULT_GUARDIAN_SEED_HEX ||
    process.env.PARSEC_GUARDIAN_SEED_HEX ||
    localEnv.PARSEC_GUARDIAN_SEED_HEX;
  if (!guardianSeedHex || !/^[0-9a-fA-F]{64}$/.test(guardianSeedHex)) {
    throw new Error("Set PARSEC_VAULT_GUARDIAN_SEED_HEX (64 hex chars, written to .env by pnpm deploy:testnet)");
  }
  const pqKp = generatePqKeypair("ml-dsa-65", hexToBytes(guardianSeedHex));

  const vaultAlphaId = deploy.contracts.treasuryVaults[0];
  const xlmSacId = deploy.contracts.xlmSacId;
  const rpcUrl = deploy.rpcUrl;
  const networkPassphrase = deploy.networkPassphrase;

  const client = new ParsecRpcClient({ rpcUrl, networkPassphrase });
  const latestLedger = (await client.server.getLatestLedger()).sequence;
  const account = await client.server.getAccount(sponsor.publicKey());

  const expirationLedger = latestLedger + 1000;
  const validUntil = latestLedger + 100;
  const nonce = xdr.Int64.fromString(String(BigInt.asIntN(64, BigInt(Date.now()) * 1000n)));

  const args = [
    Address.fromString(vaultAlphaId).toScVal(),
    Address.fromString(sponsor.publicKey()).toScVal(),
    nativeToScVal(100_000n, { type: "i128" }),
    nativeToScVal(expirationLedger, { type: "u32" }),
  ];

  // Build explicit SorobanAuthorizationEntry for VaultAlpha (enforcing mode).
  // Note: On Protocol 30 Testnet preview, recording-mode simulation against a
  // CAP-85 ExternalRef custom account hits host.0.storage.try_borrow_mut; constructing
  // the SorobanAuthorizationEntry directly exercises real enforcing __check_auth.
  const rootInvocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(xlmSacId).toScAddress(),
        functionName: "approve",
        args,
      })
    ),
    subInvocations: [],
  });

  const unsignedEntry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(vaultAlphaId).toScAddress(),
        nonce,
        signatureExpirationLedger: validUntil,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation,
  });

  let signingMs = 0;
  const signedEntry = await authorizeEntry(
    unsignedEntry,
    async (preimage) => {
      const digest = new Uint8Array(sha256(Buffer.from(preimage.toXDR())));
      const signed = signPqAction(pqKp.secretKey, "ml-dsa-65", digest);
      signingMs = signed.durationMs;
      return { signatureScVal: buildPqSignatureScVal(pqKp.publicKey, signed.signature) };
    },
    validUntil,
    networkPassphrase
  );

  const invokeOp = Operation.invokeHostFunction({
    func: xdr.HostFunction.hostFunctionTypeInvokeContract(
      new xdr.InvokeContractArgs({
        contractAddress: Address.fromString(xlmSacId).toScAddress(),
        functionName: "approve",
        args,
      })
    ),
    auth: [signedEntry],
  });

  const tx = new TransactionBuilder(account, {
    fee: "100000",
    networkPassphrase,
  })
    .addOperation(invokeOp)
    .setTimeout(60)
    .build();

  const sim = await client.server.simulateTransaction(tx, rpc.Api.SimulationAuthMode?.Enforce);
  if (rpc.Api.isSimulationError(sim)) {
    console.log("Enforcing sim events:", JSON.stringify(sim.events ?? [], null, 2).slice(0, 3000));
    throw new Error(`Enforcing simulation failed: ${sim.error}`);
  }

  const cpuInstructions = extractCpuInstructions(sim);
  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(sponsor);

  const sent = await client.server.sendTransaction(assembled);
  if (sent.status === "ERROR") {
    throw new Error(`sendTransaction rejected: ${JSON.stringify(sent.errorResult)}`);
  }

  let res = await client.server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && res.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    res = await client.server.getTransaction(sent.hash);
  }
  if (res.status !== "SUCCESS") {
    throw new Error(`Tx ${sent.hash} ended with status ${res.status}`);
  }

  const explorerUrl = `https://stellar.expert/explorer/testnet/tx/${sent.hash}`;
  const proofEntry = {
    label: `CustomAccount __check_auth (CAP-87 ML-DSA-65 on Vault Alpha)`,
    txHash: sent.hash,
    explorerUrl,
    timestamp: new Date().toISOString(),
    cpuInstructions,
    signingMs,
  };

  deploy.proofs = deploy.proofs || {};
  deploy.proofs.customAccountCheckAuth = proofEntry;
  deploy.recentTxs = [
    proofEntry,
    ...(deploy.recentTxs || []).filter((t) => t.txHash !== sent.hash),
  ];

  fs.writeFileSync(DEPLOY_PATH, JSON.stringify(deploy, null, 2) + "\n", "utf8");
  console.log("LIVE CAP-87 __check_auth ENFORCING PROOF SUCCEEDED!");
  console.log(JSON.stringify(proofEntry, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

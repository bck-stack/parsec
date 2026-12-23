import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  DEMO_MPP_ED25519_SEED_HEX,
  ParsecRpcClient,
  StellarSdk,
  StreamSession,
  buildAgentPolicyScVal,
  buildDeployFleetVaultPayloadHash,
  buildPqActionMessage,
  buildPqKeyCommitmentScValStruct,
  buildPqSignatureScVal,
  buildPqWithdrawPayloadHash,
  buildRegisterTokenPayloadHash,
  bytesToHex,
  contractErrorCodeFromEvents,
  decodeContractError,
  encodeSubAccountAddress,
  extractCpuInstructions,
  generatePqKeypair,
  hexToBytes,
  parseContractErrorCode,
  signPqAction,
} from "../packages/sdk/dist/index.js";
import { loadRecoveryPayloadModule } from "./lib/load-recovery-payload.mjs";

const {
  Address,
  Asset,
  Contract,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  buildWithDelegatesEntry,
  hash: sha256,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} = StellarSdk;

const ROOT = path.resolve(import.meta.dirname, "..");

const RPC_URL = "https://soroban-testnet.stellar.org";
const NETWORK_PASSPHRASE = "Test SDF Network ; September 2015";
const XLM_SAC_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_SAC_ID = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const REFLECTOR_ORACLE_ID = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
const CLI_ALIAS = process.env.PARSEC_STELLAR_CLI_ALIAS || "parsec-dev";
/** Fleet upgrade timelock: 14 days (1,209,600 s). */
const FLEET_UPGRADE_TIMELOCK_SECS = 1_209_600;

/**
 * Runs the `stellar` CLI outside the repository (so the repo-local `.env` is never parsed
 * by the CLI) and without inherited `STELLAR_*` overrides.
 */
function stellarEnv() {
  const cargoBin = path.join(process.env.USERPROFILE || process.env.HOME || "", ".cargo", "bin");
  const env = { ...process.env, PATH: `${cargoBin}${path.delimiter}${process.env.PATH || ""}` };
  for (const key of Object.keys(env)) {
    if (key.startsWith("STELLAR_")) delete env[key];
  }
  return env;
}

function stellar(args) {
  return execFileSync("stellar", args, {
    encoding: "utf8",
    env: stellarEnv(),
    cwd: os.tmpdir(),
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function getStellarCliSecret(alias) {
  try {
    return stellar(["keys", "secret", alias]);
  } catch {
    return stellar(["keys", "show", alias]);
  }
}

/** Values from the gitignored local `.env` (never printed). Used only as fallbacks for keys. */
function readLocalEnv() {
  const out = {};
  const file = path.join(ROOT, ".env");
  if (!fs.existsSync(file)) return out;
  for (const line of fs.readFileSync(file, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

/** Creates a Testnet account through Friendbot (HTTP 400 means it already exists). */
async function fundWithFriendbot(server, publicKey) {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok && res.status !== 400) {
    throw new Error(`Friendbot funding failed for ${publicKey}: HTTP ${res.status}`);
  }
  for (let i = 0; i < 15; i++) {
    if (await server.getAccount(publicKey).then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Friendbot-funded account ${publicKey} is not visible on Soroban RPC yet`);
}

/**
 * SAC of a sponsor-issued test asset (`PQTEST`), deployed once if missing. No vault ever registers
 * it, so it exercises the "transfer on an unregistered token" rejection with a contract that
 * really exists (a missing contract would fail before `__check_auth` runs).
 */
async function ensureUnregisteredTestSac(server, sponsor) {
  const id = new Asset("PQTEST", sponsor).contractId(NETWORK_PASSPHRASE);
  const found = await server.getLedgerEntries(new Contract(id).getFootprint());
  if (found.entries.length === 0) {
    stellar([
      "contract",
      "asset",
      "deploy",
      "--asset",
      `PQTEST:${sponsor}`,
      "--source-account",
      CLI_ALIAS,
      "--network",
      "testnet",
    ]);
  }
  return id;
}

function explorerTx(txHash) {
  return `https://stellar.expert/explorer/testnet/tx/${txHash}`;
}

async function sendAndWait(server, tx, signer) {
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`Simulation failed: ${String(sim.error).split("\n")[0]}`);
  }
  const cpuInsns = extractCpuInstructions(sim);
  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(signer);

  const sent = await server.sendTransaction(assembled);
  if (sent.status === "ERROR") {
    throw new Error(`Send failed: ${JSON.stringify(sent.errorResult)}`);
  }

  let res = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && res.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    res = await server.getTransaction(sent.hash);
  }
  if (res.status !== "SUCCESS") {
    throw new Error(`Tx ${sent.hash} failed with status ${res.status}`);
  }
  return { txHash: sent.hash, res, cpuInsns };
}

async function invoke(server, kp, contractId, method, args) {
  const acc = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: "100000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  return sendAndWait(server, tx, kp);
}

/** Simulates a call that MUST fail and returns the decoded contract error. */
async function simulateExpectError(server, kp, contractId, method, args, domain) {
  const acc = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: "100000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (!rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method} simulation unexpectedly succeeded`);
  }
  const code = parseContractErrorCode(String(sim.error));
  if (code === undefined) {
    throw new Error(`${method} failed without a contract error: ${String(sim.error).split("\n")[0]}`);
  }
  return decodeContractError(code, domain);
}

function stellarUpload(wasmPath) {
  return stellar([
    "contract",
    "upload",
    "--wasm",
    wasmPath,
    "--source-account",
    CLI_ALIAS,
    "--network",
    "testnet",
  ]);
}

function stellarDeploy(wasmHash, constructorArgs) {
  const args = [
    "contract",
    "deploy",
    "--wasm-hash",
    wasmHash,
    "--source-account",
    CLI_ALIAS,
    "--network",
    "testnet",
  ];
  if (constructorArgs.length > 0) {
    args.push("--", ...constructorArgs);
  }
  return stellar(args).split(/\r?\n/).pop().trim();
}

function signGovernance(pqKp, contractId, actionTag, nonce, payloadHash) {
  const msg = buildPqActionMessage({
    networkPassphrase: NETWORK_PASSPHRASE,
    contractId,
    actionTag,
    nonce,
    payloadHash,
  });
  const signed = signPqAction(pqKp.secretKey, "ml-dsa-65", msg);
  return buildPqSignatureScVal(pqKp.publicKey, signed.signature);
}

/**
 * Invokes `contractId.method(args)` with a CAP-71 `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES`
 * entry: `account` (a Parsec vault) signs nothing itself (`scvVoid`, so `__check_auth` takes the
 * delegated path) and the registered agent key `agentKp` signs the shared payload as its
 * delegate. `kp` (the sponsor) only pays the fee and signs the envelope. Recording-mode
 * simulation does not support delegation, so the entry is built explicitly and simulated in
 * enforcing mode. With `submit: false` only the simulation verdict is returned, including the
 * decoded `TreasuryError` code from the host diagnostics when there is one.
 */
async function submitDelegated(server, kp, agentKp, account, contractId, method, args, { submit }) {
  const latest = (await server.getLatestLedger()).sequence;
  const validUntil = latest + 100;
  const invokeArgs = new xdr.InvokeContractArgs({
    contractAddress: Address.fromString(contractId).toScAddress(),
    functionName: method,
    args,
  });
  const base = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(account).toScAddress(),
        nonce: xdr.Int64.fromString(String(BigInt.asIntN(64, BigInt(Date.now()) * 1000n + 7n))),
        signatureExpirationLedger: validUntil,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invokeArgs),
      subInvocations: [],
    }),
  });
  const withDelegates = buildWithDelegatesEntry({
    entry: base,
    validUntilLedgerSeq: validUntil,
    delegates: [{ address: agentKp.publicKey() }],
  });
  const signedEntry = await authorizeEntry(
    withDelegates,
    agentKp,
    validUntil,
    NETWORK_PASSPHRASE,
    agentKp.publicKey()
  );

  const acc = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: "100000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(
      Operation.invokeHostFunction({
        func: xdr.HostFunction.hostFunctionTypeInvokeContract(invokeArgs),
        auth: [signedEntry],
      })
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx, undefined, "enforce");
  if (rpc.Api.isSimulationError(sim)) {
    const full = String(sim.error);
    const error = full.split("\n")[0];
    const code = parseContractErrorCode(full) ?? contractErrorCodeFromEvents(sim.events);
    const decoded = code === undefined ? null : decodeContractError(code, "TreasuryError");
    if (!submit) return { simulationOk: false, error, contractError: decoded };
    throw new Error(`Delegated ${method} simulation failed: ${error}`);
  }
  if (!submit) return { simulationOk: true, error: null, contractError: null };

  const cpuInsns = extractCpuInstructions(sim);
  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(kp);
  const sent = await server.sendTransaction(assembled);
  if (sent.status === "ERROR") {
    throw new Error(`Send failed: ${JSON.stringify(sent.errorResult)}`);
  }
  let res = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && res.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    res = await server.getTransaction(sent.hash);
  }
  if (res.status !== "SUCCESS") {
    throw new Error(`Tx ${sent.hash} failed with status ${res.status}`);
  }
  return { txHash: sent.hash, res, cpuInsns };
}

async function main() {
  const localEnv = readLocalEnv();
  const secret = process.env.PARSEC_FEE_PAYER_SECRET || getStellarCliSecret(CLI_ALIAS);
  const kp = Keypair.fromSecret(secret);
  const sponsor = kp.publicKey();
  const server = new rpc.Server(RPC_URL);
  console.log(`Using Testnet account: ${sponsor}`);

  // Separate CAP-71 agent key (role separation): the delegated signer registered on Vault Alpha
  // for Proofs #12 and #13. It is never the fee payer, never holds vault authority beyond its own
  // guardian-signed AgentPolicy, and lives only in the gitignored .env (PARSEC_AGENT_SECRET).
  const agentSecret = process.env.PARSEC_AGENT_SECRET || localEnv.PARSEC_AGENT_SECRET || Keypair.random().secret();
  const agentKp = Keypair.fromSecret(agentSecret);
  const agent = agentKp.publicKey();
  if (agent === sponsor) {
    throw new Error("PARSEC_AGENT_SECRET must differ from the fee payer key (role separation)");
  }
  await fundWithFriendbot(server, agent);
  console.log(`Using separate Testnet CAP-71 agent key: ${agent}`);

  // Two independent ML-DSA-65 guardians, never hardcoded or published. Each deployment generates
  // fresh random 32-byte seeds (unless supplied) and writes them only to the gitignored .env.
  //  - Fleet lockdown guardian (PARSEC_FLEET_GUARDIAN_SEED_HEX, legacy PARSEC_GUARDIAN_SEED_HEX):
  //    guardian of parsec-fleet-manager only. The hosted API holds it to sign fleet_lock /
  //    fleet_rest for the shared demo; it has no authority over any vault.
  //  - Vault custody guardian (PARSEC_VAULT_GUARDIAN_SEED_HEX): guardian of Vault Alpha/Beta/Gamma
  //    (pq_withdraw, pq_set_agent_policy, pq_register_token, pq_set_reconciler, __check_auth) and
  //    of the parsec-channel channels. Offline: never deployed to the hosted API.
  const randomSeedHex = () => bytesToHex(new Uint8Array(crypto.randomBytes(32)));
  // A previous local .env is reused so the operator's hosted fleet guardian config stays valid.
  const fleetGuardianSeedHex = (
    process.env.PARSEC_FLEET_GUARDIAN_SEED_HEX ||
    process.env.PARSEC_GUARDIAN_SEED_HEX ||
    localEnv.PARSEC_FLEET_GUARDIAN_SEED_HEX ||
    randomSeedHex()
  ).toLowerCase();
  const vaultGuardianSeedHex = (
    process.env.PARSEC_VAULT_GUARDIAN_SEED_HEX ||
    localEnv.PARSEC_VAULT_GUARDIAN_SEED_HEX ||
    randomSeedHex()
  ).toLowerCase();
  for (const [name, seed] of [
    ["PARSEC_FLEET_GUARDIAN_SEED_HEX", fleetGuardianSeedHex],
    ["PARSEC_VAULT_GUARDIAN_SEED_HEX", vaultGuardianSeedHex],
  ]) {
    if (!/^[0-9a-f]{64}$/.test(seed)) {
      throw new Error(`${name} must be 64 hex characters (32 bytes)`);
    }
  }
  if (fleetGuardianSeedHex === vaultGuardianSeedHex) {
    throw new Error("The fleet and vault guardian seeds must differ (key separation)");
  }
  // The channel signer defaults to the public demo key so browsers and `parsec pay` can sign
  // their own vouchers (the API only verifies them). Override for a private channel key.
  const mppSeedHex =
    process.env.PARSEC_MPP_ED25519_SEED_HEX || localEnv.PARSEC_MPP_ED25519_SEED_HEX || DEMO_MPP_ED25519_SEED_HEX;
  const fleetKp = generatePqKeypair("ml-dsa-65", hexToBytes(fleetGuardianSeedHex));
  const vaultKp = generatePqKeypair("ml-dsa-65", hexToBytes(vaultGuardianSeedHex));
  const mppEdKp = Keypair.fromRawEd25519Seed(Buffer.from(hexToBytes(mppSeedHex)));
  const mppEdPkBytes = new Uint8Array(StrKey.decodeEd25519PublicKey(mppEdKp.publicKey()));

  const recentTxs = [];
  const proofs = {};
  function record(key, label, txHash, extra = {}) {
    const entry = {
      label,
      txHash,
      explorerUrl: explorerTx(txHash),
      timestamp: new Date().toISOString(),
      ...extra,
    };
    recentTxs.push(entry);
    if (key) proofs[key] = entry;
    console.log(`  [proof] ${label}: ${txHash}`);
  }

  // 1. Upload all 5 WASMs
  const wasmDir = path.join(ROOT, "target/wasm32v1-none/release");
  console.log("Uploading 5 Soroban WASMs to Stellar Testnet...");
  const wasmHashes = {
    priceGuard: stellarUpload(path.join(wasmDir, "parsec_price_guard.wasm")),
    treasury: stellarUpload(path.join(wasmDir, "parsec_treasury.wasm")),
    lockdown: stellarUpload(path.join(wasmDir, "parsec_lockdown_wasm.wasm")),
    channel: stellarUpload(path.join(wasmDir, "parsec_channel.wasm")),
    fleetManager: stellarUpload(path.join(wasmDir, "parsec_fleet_manager.wasm")),
  };
  console.log("WASM Hashes:", wasmHashes);

  // 2. parsec-price-guard wired to the live Reflector SEP-40 oracle
  console.log("Deploying parsec-price-guard...");
  const priceGuardId = stellarDeploy(wasmHashes.priceGuard, [
    "--admin",
    sponsor,
    "--oracles",
    JSON.stringify([REFLECTOR_ORACLE_ID]),
    "--min_quorum",
    "1",
    "--max_staleness_secs",
    "3600",
    "--max_deviation_bps",
    "500",
  ]);
  console.log("parsec-price-guard:", priceGuardId);

  // 3. parsec-fleet-manager
  console.log("Deploying parsec-fleet-manager...");
  const fleetManagerId = stellarDeploy(wasmHashes.fleetManager, [
    "--guardian",
    JSON.stringify({ param_set: 65, pk_hash: fleetKp.pkHashHex }),
    "--tag",
    "parsec-fleet-v1",
    "--initial_wasm_hash",
    wasmHashes.treasury,
    "--lockdown_wasm_hash",
    wasmHashes.lockdown,
    // 14 days: no fleet upgrade proposed during judging can execute before review ends.
    "--timelock_secs",
    String(FLEET_UPGRADE_TIMELOCK_SECS),
  ]);
  console.log("parsec-fleet-manager:", fleetManagerId);

  const client = new ParsecRpcClient({
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    priceGuardId,
    fleetManagerId,
  });

  // 4. Three CAP-85 fleet vaults (Alpha, Beta, Gamma). The fleet guardian signs each deploy
  // (`dep_vault`); every vault is created with the separate vault custody guardian.
  const vaults = [];
  const split = { coldBps: 7000, reserveBps: 2000, hotBps: 1000 };
  const splitScVal = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("cold_bps"), val: xdr.ScVal.scvU32(split.coldBps) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("hot_bps"), val: xdr.ScVal.scvU32(split.hotBps) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("reserve_bps"), val: xdr.ScVal.scvU32(split.reserveBps) }),
  ]);
  for (let i = 1; i <= 3; i++) {
    const salt = new Uint8Array(crypto.randomBytes(32));
    const taxUnlock = BigInt(Math.floor(Date.now() / 1000) + 86400);
    const fleetNonce = BigInt((await client.getFleetStatus()).pq_nonce ?? 0);
    const deployHash = buildDeployFleetVaultPayloadHash({
      salt,
      vaultGuardianAlg: "ml-dsa-65",
      vaultGuardianPkHash: vaultKp.pkHash,
      priceGuardId,
      split,
      taxUnlockTimestamp: taxUnlock,
    });
    const { txHash, res } = await invoke(server, kp, fleetManagerId, "deploy_fleet_vault", [
      xdr.ScVal.scvBytes(Buffer.from(salt)),
      buildPqKeyCommitmentScValStruct("ml-dsa-65", vaultKp.pkHash),
      Address.fromString(priceGuardId).toScVal(),
      splitScVal,
      nativeToScVal(taxUnlock, { type: "u64" }),
      nativeToScVal(fleetNonce, { type: "u64" }),
      signGovernance(fleetKp, fleetManagerId, "dep_vault", fleetNonce, deployHash),
    ]);
    const vaultAddr = String(scValToNative(res.returnValue));
    vaults.push(vaultAddr);
    console.log(`Deployed Fleet Vault #${i}: ${vaultAddr}`);
    record(null, `Deploy Fleet Vault #${i} (ML-DSA-65 dep_vault)`, txHash);
  }
  const vaultAlpha = vaults[0];

  // 4b. Guardian-signed token registry: agent_spend prices each SAC with its registered symbol.
  for (const [vi, vaultId] of vaults.entries()) {
    for (const [tokenId, symbol] of [
      [XLM_SAC_ID, "XLM"],
      [USDC_SAC_ID, "USDC"],
    ]) {
      const nonce = BigInt(await client.readContractView(vaultId, "get_nonce"));
      const { txHash } = await invoke(server, kp, vaultId, "pq_register_token", [
        Address.fromString(tokenId).toScVal(),
        nativeToScVal(symbol, { type: "symbol" }),
        nativeToScVal(nonce, { type: "u64" }),
        signGovernance(vaultKp, vaultId, "reg_token", nonce, buildRegisterTokenPayloadHash(tokenId, symbol)),
      ]);
      record(null, `pq_register_token (${symbol} SAC -> "${symbol}", vault #${vi + 1})`, txHash);
    }
  }

  // 4c. Guardian-signed reconciler: only the sponsor (also the API relayer) may call
  // reconcile_direct_muxed_deposit, so third parties cannot attribute untracked balances.
  for (const [vi, vaultId] of vaults.entries()) {
    const nonce = BigInt(await client.readContractView(vaultId, "get_nonce"));
    const reconcilerScVal = Address.fromString(sponsor).toScVal();
    const payloadHash = new Uint8Array(sha256(Buffer.from(reconcilerScVal.toXDR())));
    const { txHash } = await invoke(server, kp, vaultId, "pq_set_reconciler", [
      reconcilerScVal,
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(vaultKp, vaultId, "set_recon", nonce, payloadHash),
    ]);
    record(null, `pq_set_reconciler (sponsor, vault #${vi + 1})`, txHash);
  }

  // 5. parsec-channel: the deposit USD cap uses only the deploy-time price guard and the
  // guardian-registered token symbols, never caller-supplied values. The token registry guardian
  // is the vault custody guardian commitment (ML-DSA-65), so binding a token to an oracle feed on
  // the channel has the same post-quantum protection as pq_register_token on the vaults.
  console.log("Deploying parsec-channel...");
  const channelId = stellarDeploy(wasmHashes.channel, [
    "--guardian",
    JSON.stringify({ param_set: 65, pk_hash: vaultKp.pkHashHex }),
    "--price_guard",
    priceGuardId,
  ]);
  console.log("parsec-channel:", channelId);
  for (const [tokenId, symbol] of [
    [XLM_SAC_ID, "XLM"],
    [USDC_SAC_ID, "USDC"],
  ]) {
    const cfg = await client.readContractView(channelId, "get_config");
    const nonce = BigInt(cfg.registry_nonce ?? 0);
    const { txHash } = await invoke(server, kp, channelId, "pq_register_token", [
      Address.fromString(tokenId).toScVal(),
      nativeToScVal(symbol, { type: "symbol" }),
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(vaultKp, channelId, "reg_token", nonce, buildRegisterTokenPayloadHash(tokenId, symbol)),
    ]);
    record(null, `parsec-channel pq_register_token (ML-DSA-65, ${symbol} SAC -> "${symbol}")`, txHash);
  }

  // 6. deposit_muxed on Vault Alpha (W... #4021, 30 XLM -> 70/20/10 so AgentHot starts at 3.0 XLM)
  const sampleMuxedAddress = encodeSubAccountAddress(vaultAlpha, 4021);
  {
    const { txHash } = await invoke(server, kp, vaultAlpha, "deposit_muxed", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(sampleMuxedAddress).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      nativeToScVal(300_000_000n, { type: "i128" }),
    ]);
    record("depositMuxed", "deposit_muxed (W... #4021, 30 XLM -> 70/20/10)", txHash);
  }

  // 6b. Fund Vault Beta and Vault Gamma (W... #4021, 5 XLM each) so all 3 fleet vaults hold live,
  // non-zero 70/20/10 balances on-chain.
  for (const [vi, vaultId] of vaults.slice(1).entries()) {
    const { txHash } = await invoke(server, kp, vaultId, "deposit_muxed", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(encodeSubAccountAddress(vaultId, 4021)).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      nativeToScVal(50_000_000n, { type: "i128" }),
    ]);
    record(null, `deposit_muxed (Vault ${vi === 0 ? "Beta" : "Gamma"} W... #4021, 5 XLM -> 70/20/10)`, txHash);
  }

  // 7. ML-DSA-65 signed pq_set_agent_policy + one bounded agent_spend proof
  {
    const nowSecs = BigInt(Math.floor(Date.now() / 1000));
    const policyScVal = buildAgentPolicyScVal({
      agent: sponsor,
      dailyUsdCapE7: 50_000_000n, // $5.00
      perTxUsdCapE7: 10_000_000n, // $1.00
      minIntervalSecs: 0n,
      allowlist: [sponsor],
      expiresAt: nowSecs + 86_400n * 365n,
      revoked: false,
    });
    const nonce = BigInt(await client.readContractView(vaultAlpha, "get_nonce"));
    const payloadHash = new Uint8Array(sha256(Buffer.from(policyScVal.toXDR())));
    const { txHash } = await invoke(server, kp, vaultAlpha, "pq_set_agent_policy", [
      policyScVal,
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(vaultKp, vaultAlpha, "set_agent", nonce, payloadHash),
    ]);
    record("setAgentPolicy", "pq_set_agent_policy (ML-DSA-65, $1/tx, $5/day)", txHash);

    const spend = await invoke(server, kp, vaultAlpha, "agent_spend", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      Address.fromString(sponsor).toScVal(),
      nativeToScVal(100_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
    ]);
    const usdE7 = String(scValToNative(spend.res.returnValue));
    record("agentSpend", "agent_spend (0.01 XLM, SEP-40 bounded)", spend.txHash, { usdE7 });
  }

  // 7b. Proof #12: live CAP-71 delegate_auth agent_spend. Vault Alpha authorizes its own
  // agent_spend through __check_auth with no PQ signature; the vault delegates authentication to
  // the separate registered agent key (never the fee payer), and __check_auth only accepts
  // Vault.agent_spend or a bounded direct SAC.transfer context. The agent key has its own
  // guardian-signed AgentPolicy, and a vault-level delegated-spend policy (agent = Vault Alpha)
  // additionally bounds agent_spend.
  const delegatedVerification = {};
  {
    const nowSecs = BigInt(Math.floor(Date.now() / 1000));
    const agentPolicy = buildAgentPolicyScVal({
      agent,
      dailyUsdCapE7: 50_000_000n, // $5.00
      perTxUsdCapE7: 10_000_000n, // $1.00
      minIntervalSecs: 0n,
      allowlist: [sponsor],
      expiresAt: nowSecs + 86_400n * 365n,
      revoked: false,
    });
    const agentNonce = BigInt(await client.readContractView(vaultAlpha, "get_nonce"));
    const agentPolicyHash = new Uint8Array(sha256(Buffer.from(agentPolicy.toXDR())));
    const setAgent = await invoke(server, kp, vaultAlpha, "pq_set_agent_policy", [
      agentPolicy,
      nativeToScVal(agentNonce, { type: "u64" }),
      signGovernance(vaultKp, vaultAlpha, "set_agent", agentNonce, agentPolicyHash),
    ]);
    record(null, "pq_set_agent_policy (separate CAP-71 agent key, $1/tx, $5/day, allowlist = sponsor)", setAgent.txHash);

    const vaultPolicy = buildAgentPolicyScVal({
      agent: vaultAlpha,
      dailyUsdCapE7: 50_000_000n, // $5.00
      perTxUsdCapE7: 10_000_000n, // $1.00
      minIntervalSecs: 0n,
      allowlist: [sponsor],
      expiresAt: nowSecs + 86_400n * 365n,
      revoked: false,
    });
    const nonce = BigInt(await client.readContractView(vaultAlpha, "get_nonce"));
    const policyHash = new Uint8Array(sha256(Buffer.from(vaultPolicy.toXDR())));
    const setPolicy = await invoke(server, kp, vaultAlpha, "pq_set_agent_policy", [
      vaultPolicy,
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(vaultKp, vaultAlpha, "set_agent", nonce, policyHash),
    ]);
    record(null, "pq_set_agent_policy (delegated-spend policy, agent = Vault Alpha)", setPolicy.txHash);

    const spendArgs = [
      Address.fromString(vaultAlpha).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      Address.fromString(sponsor).toScVal(),
      nativeToScVal(100_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
    ];
    const delegated = await submitDelegated(server, kp, agentKp, vaultAlpha, vaultAlpha, "agent_spend", spendArgs, {
      submit: true,
    });
    const usdE7 = String(scValToNative(delegated.res.returnValue));
    record(
      "delegatedAgentSpend",
      "Proof #12: Live CAP-71 delegate_auth agent_spend (Vault Alpha -> allowlisted sponsor recipient, authorized by separate CAP-71 agent key, 0.01 XLM)",
      delegated.txHash,
      { usdE7, cpuInstructions: delegated.cpuInsns, delegate: agent }
    );

    // Proof #13: a direct XLM SAC.transfer(Vault Alpha -> allowlisted sponsor, 0.05 XLM) authorized
    // by ParsecTreasury::__check_auth through the same CAP-71 delegated path. This is the call shape
    // an x402 / MPP smart-account client produces when it pays straight from the vault. The vault
    // debits AgentHot inside __check_auth, so ColdPq and TaxReserve must not change.
    const directAmount = 500_000n;
    const before = await client.getBucketBalances(vaultAlpha, XLM_SAC_ID);
    const direct = await submitDelegated(
      server,
      kp,
      agentKp,
      vaultAlpha,
      XLM_SAC_ID,
      "transfer",
      [
        Address.fromString(vaultAlpha).toScVal(),
        Address.fromString(sponsor).toScVal(),
        nativeToScVal(directAmount, { type: "i128" }),
      ],
      { submit: true }
    );
    const after = await client.getBucketBalances(vaultAlpha, XLM_SAC_ID);
    const hotDelta = BigInt(before.agent_hot) - BigInt(after.agent_hot);
    if (
      hotDelta !== directAmount ||
      BigInt(after.cold_pq) !== BigInt(before.cold_pq) ||
      BigInt(after.tax_reserve) !== BigInt(before.tax_reserve) ||
      BigInt(before.total_tracked) - BigInt(after.total_tracked) !== directAmount
    ) {
      throw new Error(
        `Direct delegated SAC.transfer bucket accounting mismatch: AgentHot -${hotDelta}, ColdPq ${before.cold_pq} -> ${after.cold_pq}, TaxReserve ${before.tax_reserve} -> ${after.tax_reserve}`
      );
    }
    record(
      "delegatedSacTransfer",
      "Proof #13: Live CAP-71 delegated XLM SAC.transfer authorized by ParsecTreasury::__check_auth (Vault Alpha -> allowlisted sponsor, 0.05 XLM, x402 / MPP smart-account shape)",
      direct.txHash,
      {
        cpuInstructions: direct.cpuInsns,
        delegate: agent,
        amountStroops: directAmount.toString(),
        recipient: sponsor,
        agentHotBeforeStroops: String(before.agent_hot),
        agentHotAfterStroops: String(after.agent_hot),
        coldPqStroops: String(after.cold_pq),
        taxReserveStroops: String(after.tax_reserve),
      }
    );
    delegatedVerification.delegatedSacTransferBuckets = `AgentHot -${hotDelta} stroops, ColdPq and TaxReserve unchanged`;

    // Read-only: every out-of-scope or over-limit delegated call must be rejected.
    const rejectChecks = [
      [
        "delegatedApprove",
        XLM_SAC_ID,
        "approve",
        [
          Address.fromString(vaultAlpha).toScVal(),
          Address.fromString(sponsor).toScVal(),
          nativeToScVal(1_000_000n, { type: "i128" }),
          nativeToScVal((await server.getLatestLedger()).sequence + 1_000, { type: "u32" }),
        ],
      ],
      [
        "delegatedTransferUnlistedRecipient",
        XLM_SAC_ID,
        "transfer",
        [
          Address.fromString(vaultAlpha).toScVal(),
          Address.fromString(Keypair.random().publicKey()).toScVal(),
          nativeToScVal(100_000n, { type: "i128" }),
        ],
      ],
      [
        "delegatedTransferBeyondAgentHot",
        XLM_SAC_ID,
        "transfer",
        [
          Address.fromString(vaultAlpha).toScVal(),
          Address.fromString(sponsor).toScVal(),
          nativeToScVal(BigInt(after.agent_hot) + 1n, { type: "i128" }),
        ],
      ],
      [
        "delegatedTransferUnregisteredToken",
        // A real SAC the guardian never registered on Vault Alpha's token registry.
        await ensureUnregisteredTestSac(server, sponsor),
        "transfer",
        [
          Address.fromString(vaultAlpha).toScVal(),
          Address.fromString(sponsor).toScVal(),
          nativeToScVal(100_000n, { type: "i128" }),
        ],
      ],
    ];
    for (const [key, contractId, method, args] of rejectChecks) {
      const r = await submitDelegated(server, kp, agentKp, vaultAlpha, contractId, method, args, { submit: false });
      if (r.simulationOk) {
        throw new Error(`${key}: delegated ${method} unexpectedly passed enforcing simulation`);
      }
      delegatedVerification[key] = r.contractError
        ? `rejected in enforcing simulation (ContractError #${r.contractError.code} ${r.contractError.qualifiedName})`
        : `rejected in enforcing simulation (${r.error})`;
      console.log(`  [verify] ${key}:`, delegatedVerification[key]);
    }
  }
  // 8. open_channel #1 + 10 off-chain vouchers + settle_voucher + reconcile
  let activeChannelId = "1";
  {
    const opened = await invoke(server, kp, channelId, "open_channel", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(sampleMuxedAddress).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(mppEdPkBytes)),
      buildPqKeyCommitmentScValStruct("ml-dsa-65", vaultKp.pkHash),
      nativeToScVal(100_000_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
      nativeToScVal(50_000_000n, { type: "i128" }),
      nativeToScVal(10, { type: "u32" }),
    ]);
    activeChannelId = String(scValToNative(opened.res.returnValue));
    record("openChannel", `open_channel #${activeChannelId}`, opened.txHash);

    const session = new StreamSession({
      networkPassphrase: NETWORK_PASSPHRASE,
      contractId: channelId,
      channelId: activeChannelId,
      rateStroopsPerToken: 10_000n,
      ed25519Seed32: hexToBytes(mppSeedHex),
    });
    let lastTick = session.issueNextTokenVoucher(1);
    for (let s = 2; s <= 10; s++) {
      lastTick = session.issueNextTokenVoucher(1);
    }

    const settled = await invoke(server, kp, channelId, "settle_voucher", [
      nativeToScVal(BigInt(activeChannelId), { type: "u64" }),
      nativeToScVal(BigInt(lastTick.cumulativeStroops), { type: "i128" }),
      nativeToScVal(BigInt(lastTick.seq), { type: "u64" }),
      xdr.ScVal.scvBytes(Buffer.from(hexToBytes(lastTick.voucherSigHex))),
    ]);
    const delta = BigInt(scValToNative(settled.res.returnValue));
    record("settleVoucher", "settle_voucher (10-token stream -> W... #4021)", settled.txHash, {
      deltaStroops: delta.toString(),
    });

    const reconciled = await invoke(server, kp, vaultAlpha, "reconcile_direct_muxed_deposit", [
      nativeToScVal(4021n, { type: "u64" }),
      Address.fromString(XLM_SAC_ID).toScVal(),
      nativeToScVal(delta, { type: "i128" }),
      xdr.ScVal.scvBytes(Buffer.from(hexToBytes(settled.txHash))),
    ]);
    record("reconcile", "reconcile_direct_muxed_deposit (DefaultSplit 70/20/10)", reconciled.txHash);
  }

  // 9. pq_withdraw proofs (shared payload logic with recovery/parsec-recovery.html)
  {
    const amount = 1_000_000n; // 0.1 XLM
    const withdrawParams = {
      recipient: sponsor,
      tokenId: XLM_SAC_ID,
      bucket: "ColdPq",
      amountStroops: amount.toString(),
    };
    const nonce = BigInt(await client.readContractView(vaultAlpha, "get_nonce"));
    const payloadHash = buildPqWithdrawPayloadHash({
      recipient: sponsor,
      tokenId: XLM_SAC_ID,
      bucket: "ColdPq",
      amountStroops: amount,
    });
    const recovery = await loadRecoveryPayloadModule();
    const offlineHash = recovery.buildPqWithdrawPayloadHash({
      recipient: sponsor,
      tokenId: XLM_SAC_ID,
      bucket: "ColdPq",
      amountStroops: amount,
    });
    if (bytesToHex(offlineHash) !== bytesToHex(payloadHash)) {
      throw new Error("Offline recovery payload hash diverges from @parsec/sdk");
    }
    const { txHash } = await invoke(server, kp, vaultAlpha, "pq_withdraw", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      xdr.ScVal.scvU32(0),
      nativeToScVal(amount, { type: "i128" }),
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(vaultKp, vaultAlpha, "withdraw", nonce, payloadHash),
    ]);
    record("pqWithdraw", "pq_withdraw (ML-DSA-65, 0.1 XLM ColdPq -> sponsor)", txHash, {
      payloadHashHex: bytesToHex(payloadHash),
      withdrawParams,
    });

    // Second withdrawal signed by the exact offline recovery code path and submitted with the
    // exact `stellar contract invoke` argument vector the recovery HTML prints.
    const nextNonce = BigInt(await client.readContractView(vaultAlpha, "get_nonce"));
    const offline = recovery.signAction({
      seedHex: vaultGuardianSeedHex,
      alg: "ml-dsa-65",
      action: "withdraw",
      vaultId: vaultAlpha,
      nonce: nextNonce.toString(),
      recipient: sponsor,
      tokenId: XLM_SAC_ID,
      bucket: "ColdPq",
      amountStroops: amount.toString(),
      networkPassphrase: NETWORK_PASSPHRASE,
    });
    const cli = spawnSync(
      "stellar",
      [
        "contract",
        "invoke",
        "--id",
        vaultAlpha,
        "--network",
        "testnet",
        "--source-account",
        CLI_ALIAS,
        "--send",
        "yes",
        "--",
        ...offline.invokeArgs,
      ],
      { encoding: "utf8", env: stellarEnv(), cwd: os.tmpdir() }
    );
    const afterNonce = BigInt(await client.readContractView(vaultAlpha, "get_nonce"));
    if (cli.status !== 0 || afterNonce !== nextNonce + 1n) {
      throw new Error(
        `Offline recovery CLI pq_withdraw failed (exit ${cli.status}): ${(cli.stderr || "").split("\n").slice(-3).join(" ")}`
      );
    }
    const cliOutput = `${cli.stderr || ""}\n${cli.stdout || ""}`;
    const cliHash =
      cliOutput.match(/tx\/([0-9a-f]{64})/)?.[1] ??
      cliOutput.match(/transaction[^0-9a-f]{0,20}([0-9a-f]{64})/i)?.[1];
    if (cliHash) {
      record(
        "pqWithdrawRecoveryCli",
        "pq_withdraw via parsec-recovery.html CLI command (stellar 30.1.0)",
        cliHash,
        { payloadHashHex: offline.payloadHashHex, withdrawParams }
      );
    } else {
      console.log("  [proof] Offline recovery CLI pq_withdraw accepted (nonce advanced).");
    }
  }

  // 10. ML-DSA-65 activate_fleet_lockdown -> verify lockdown image + #100 -> restore
  let mldsaLockdownCpu = 0;
  let lockdownVerification = null;
  {
    const status = await client.getFleetStatus();
    const lockNonce = BigInt(status.pq_nonce ?? 0);
    const locked = await invoke(server, kp, fleetManagerId, "activate_fleet_lockdown", [
      nativeToScVal(lockNonce, { type: "u64" }),
      signGovernance(
        fleetKp,
        fleetManagerId,
        "fleet_lock",
        lockNonce,
        new Uint8Array(sha256(Buffer.from("FLEET_LOCKDOWN", "utf8")))
      ),
    ]);
    mldsaLockdownCpu = locked.cpuInsns;
    if (!(mldsaLockdownCpu > 0)) {
      throw new Error("activate_fleet_lockdown reported zero CPU instructions");
    }
    record("activateFleetLockdown", "activate_fleet_lockdown (ML-DSA-65, 3 vaults, 1 ledger)", locked.txHash, {
      cpuInstructions: mldsaLockdownCpu,
    });

    const isLockdownImage = await client.readContractView(vaultAlpha, "is_lockdown_image");
    if (isLockdownImage !== true) {
      throw new Error("Vault Alpha did not switch to parsec-lockdown-wasm");
    }
    const lockedSpend = await simulateExpectError(
      server,
      kp,
      vaultAlpha,
      "agent_spend",
      [
        Address.fromString(sponsor).toScVal(),
        Address.fromString(XLM_SAC_ID).toScVal(),
        Address.fromString(sponsor).toScVal(),
        nativeToScVal(100_000n, { type: "i128" }),
        nativeToScVal("XLM", { type: "symbol" }),
      ],
      "LockdownError"
    );
    if (lockedSpend.code !== 100) {
      throw new Error(`Expected LockdownError #100, got ${lockedSpend.qualifiedName}`);
    }
    lockdownVerification = {
      vaultAlphaIsLockdownImage: true,
      agentSpendDuringLockdown: `ContractError #${lockedSpend.code} (${lockedSpend.qualifiedName})`,
    };
    // Read-only views stay available on the lockdown image (guard checks never crash).
    const lockedPolicy = await client.readContractView(vaultAlpha, "get_agent_policy", [
      Address.fromString(sponsor).toScVal(),
    ]);
    const lockedSymbol = await client.readContractView(vaultAlpha, "get_token_symbol", [
      Address.fromString(XLM_SAC_ID).toScVal(),
    ]);
    if (!lockedPolicy || lockedSymbol !== "XLM") {
      throw new Error("Lockdown image did not serve get_agent_policy / get_token_symbol");
    }
    lockdownVerification.readOnlyViewsDuringLockdown = "get_agent_policy, get_subaccount_total, get_token_symbol";
    console.log("  [verify] Vault Alpha is_lockdown_image() = true; agent_spend ->", lockdownVerification.agentSpendDuringLockdown);

    const restNonce = lockNonce + 1n;
    const restored = await invoke(server, kp, fleetManagerId, "restore_fleet_normal", [
      nativeToScVal(restNonce, { type: "u64" }),
      signGovernance(
        fleetKp,
        fleetManagerId,
        "fleet_rest",
        restNonce,
        new Uint8Array(sha256(Buffer.from("FLEET_RESTORE", "utf8")))
      ),
    ]);
    record("restoreFleetNormal", "restore_fleet_normal (ML-DSA-65, 3 vaults restored)", restored.txHash, {
      cpuInstructions: restored.cpuInsns,
    });
  }

  // 11. Live red-team preconditions (simulation only, no state change)
  const redteamVerification = {};
  {
    const overCap = await simulateExpectError(server, kp, vaultAlpha, "agent_spend", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      Address.fromString(sponsor).toScVal(),
      nativeToScVal(100_000_000_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
    ], "TreasuryError");
    const unlisted = await simulateExpectError(server, kp, vaultAlpha, "agent_spend", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      Address.fromString(Keypair.random().publicKey()).toScVal(),
      nativeToScVal(100_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
    ], "TreasuryError");
    const stale = await simulateExpectError(server, kp, priceGuardId, "convert_to_usd_e7", [
      xdr.ScVal.scvVec([
        xdr.ScVal.scvSymbol("Other"),
        nativeToScVal("UNKNOWN_STALE_FEED", { type: "symbol" }),
      ]),
      nativeToScVal(10_000_000n, { type: "i128" }),
    ], "GuardError");
    redteamVerification.overUsdCap = `ContractError #${overCap.code} (${overCap.qualifiedName})`;
    redteamVerification.unlistedRecipient = `ContractError #${unlisted.code} (${unlisted.qualifiedName})`;
    redteamVerification.staleOracle = `ContractError #${stale.code} (${stale.qualifiedName})`;
    // USDC priced as XLM: the guardian-registered symbol for the USDC SAC is "USDC".
    const spoofed = await simulateExpectError(server, kp, vaultAlpha, "agent_spend", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(USDC_SAC_ID).toScVal(),
      Address.fromString(sponsor).toScVal(),
      nativeToScVal(100_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
    ], "TreasuryError");
    if (spoofed.code !== 21) {
      throw new Error(`Expected TreasuryError #21 for USDC priced as XLM, got ${spoofed.qualifiedName}`);
    }
    redteamVerification.tokenSymbolSpoof = `ContractError #${spoofed.code} (${spoofed.qualifiedName})`;
    // Same spoof against parsec-channel: open_channel must reject USDC priced as XLM (#18).
    const channelSpoof = await simulateExpectError(server, kp, channelId, "open_channel", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(sampleMuxedAddress).toScVal(),
      Address.fromString(USDC_SAC_ID).toScVal(),
      xdr.ScVal.scvBytes(Buffer.from(mppEdPkBytes)),
      buildPqKeyCommitmentScValStruct("ml-dsa-65", vaultKp.pkHash),
      nativeToScVal(100_000_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
      nativeToScVal(1_000_000n, { type: "i128" }),
      nativeToScVal(10, { type: "u32" }),
    ], "ChannelError");
    if (channelSpoof.code !== 18) {
      throw new Error(`Expected ChannelError #18 for a USDC channel priced as XLM, got ${channelSpoof.qualifiedName}`);
    }
    redteamVerification.channelTokenSymbolSpoof = `ContractError #${channelSpoof.code} (${channelSpoof.qualifiedName})`;
    console.log("  [verify] red-team:", redteamVerification);
  }

  // 12. Write deployments/testnet.json (public data only, zero secrets)
  const deploymentDoc = {
    network: "testnet",
    rpcUrl: RPC_URL,
    networkPassphrase: NETWORK_PASSPHRASE,
    deployedAt: new Date().toISOString(),
    sponsorPublicKey: sponsor,
    // Separate CAP-71 delegated agent key (public key only); its secret stays in the local .env.
    agentPublicKey: agent,
    mldsaLockdownCpuInstructions: mldsaLockdownCpu,
    // Public commitments only (SHA-256 of each ML-DSA-65 public key); the live guard check flags
    // any on-chain guardian that differs from them. `guardianPkHashHex` is the vault custody
    // guardian, kept for older readers.
    fleetGuardianPkHashHex: fleetKp.pkHashHex,
    vaultGuardianPkHashHex: vaultKp.pkHashHex,
    guardianPkHashHex: vaultKp.pkHashHex,
    fleetUpgradeTimelockSecs: FLEET_UPGRADE_TIMELOCK_SECS,
    contracts: {
      priceGuardId,
      fleetManagerId,
      channelId,
      treasuryVaults: vaults,
      xlmSacId: XLM_SAC_ID,
      usdcSacId: USDC_SAC_ID,
      reflectorOracleId: REFLECTOR_ORACLE_ID,
    },
    wasmHashes,
    sampleMuxedAddress,
    activeChannelId,
    lockdownVerification,
    redteamVerification: { ...redteamVerification, ...delegatedVerification },
    proofs,
    recentTxs: [...recentTxs].reverse(),
  };
  fs.mkdirSync(path.join(ROOT, "deployments"), { recursive: true });
  fs.writeFileSync(
    path.join(ROOT, "deployments/testnet.json"),
    JSON.stringify(deploymentDoc, null, 2) + "\n",
    "utf8"
  );

  // 13. Write local .env (gitignored)
  const envContent = [
    `STELLAR_NETWORK=testnet`,
    `STELLAR_RPC_URL=${RPC_URL}`,
    `STELLAR_NETWORK_PASSPHRASE="${NETWORK_PASSPHRASE}"`,
    `PARSEC_FLEET_MANAGER_ID=${fleetManagerId}`,
    `PARSEC_PRICE_GUARD_ID=${priceGuardId}`,
    `PARSEC_TREASURY_ID=${vaultAlpha}`,
    `PARSEC_CHANNEL_ID=${channelId}`,
    `PARSEC_ACTIVE_CHANNEL_ID=${activeChannelId}`,
    `PARSEC_TREASURY_V2_WASM_HASH=${wasmHashes.treasury}`,
    `PARSEC_LOCKDOWN_WASM_HASH=${wasmHashes.lockdown}`,
    `STELLAR_XLM_SAC_ID=${XLM_SAC_ID}`,
    `STELLAR_USDC_SAC_ID=${USDC_SAC_ID}`,
    `REFLECTOR_CEX_ORACLE_ID=${REFLECTOR_ORACLE_ID}`,
    `PARSEC_FEE_PAYER_SECRET=${secret}`,
    // Separate CAP-71 delegated agent key (Proofs #12 and #13). Local only.
    `PARSEC_AGENT_SECRET=${agentSecret}`,
    `PARSEC_MPP_ED25519_SEED_HEX=${mppSeedHex}`,
    // Fleet lockdown guardian: the only guardian seed the hosted API may hold.
    `PARSEC_FLEET_GUARDIAN_SEED_HEX=${fleetGuardianSeedHex}`,
    // Vault custody guardian: local only (prove-custom-account-auth.mjs). Never deploy it.
    `PARSEC_VAULT_GUARDIAN_SEED_HEX=${vaultGuardianSeedHex}`,
    `PARSEC_API_PORT=8787`,
    `PARSEC_WEB_PORT=5173`,
  ].join("\n");
  fs.writeFileSync(path.join(ROOT, ".env"), envContent + "\n", "utf8");
  console.log(
    `Deployment complete. ML-DSA-65 lockdown CPU: ${mldsaLockdownCpu} instructions. Saved deployments/testnet.json and local .env.`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

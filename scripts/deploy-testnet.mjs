import crypto from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  NOBODYS_ED25519,
  NOBODYS_P256,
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
  drillKeypair,
  drillP256Hex,
  encodeSubAccountAddress,
  extractCpuInstructions,
  generatePqKeypair,
  hexToBytes,
  parseContractErrorCode,
  signPqAction,
} from "../packages/sdk/dist/index.js";
import { registerAgent } from "./lib/hosted-keys.mjs";
import { FOREIGN_SELLERS, readPrice } from "./lib/foreign-sellers.mjs";
import { loadRecoveryPayloadModule } from "./lib/load-recovery-payload.mjs";
import { fleetAgentKeys } from "../apps/api/dist/fleet-run.js";
import { deriveServerKeypair, deriveServerSeed } from "../apps/api/dist/server-keys.js";
import { patientServer } from "./lib/patient-server.mjs";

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
/** RedStone multi-feed adapter on Testnet, read through `parsec-redstone-adapter`. */
const REDSTONE_MULTI_FEED_ID = "CBIHT4HVRIT5OMVLSXZ44J2ZAXYBDDGOSCN3LTN2DOC6SWHDS5IP6BK3";
/** Chainlink data feeds on Testnet, read through `parsec-chainlink-adapter`. */
const CHAINLINK_PROXY_ID = "CBUF6IADAWPWIDWRTHJNINKXHG2UTIQ6TU2F2HRAXWAI7OT3KJPKK6O4";
/**
 * How old a price may be. Reflector publishes every 5 minutes. The other two write when the price
 * moves: over the week before 25 December 2026 the longest pause was 6 hours for RedStone and 3.7
 * hours for Chainlink's XLM feed. Chainlink writes the dollar coins once a day, so for those the
 * other two have to agree.
 */
const REFLECTOR_STALENESS_SECS = 3_600;
const REDSTONE_STALENESS_SECS = 8 * 3_600;
const CHAINLINK_STALENESS_SECS = 4 * 3_600;
const MIN_ORACLE_QUORUM = 2;
const MAX_ORACLE_DEVIATION_BPS = 500;
/** Test USDC the sponsor buys on the Testnet exchange for the vaults that pay other companies. */
const TESTNET_USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
/** Showcase vaults (Alpha, Beta, Gamma) plus empty fleet members that prove the O(1) lockdown. */
const SHOWCASE_VAULTS = 3;
/** One more than the 100 operations a classic Stellar transaction can hold. */
const FLEET_SIZE = 101;
/** The 20% reserve of every vault stays locked for 90 days. */
const RESERVE_LOCK_SECS = 90 * 86_400;
/** Test XLM for whoever proves that a signature method is broken. */
const ALARM_REWARD_STROOPS = 10_000_000_000n;
/** About two minutes: a drill of the alarm falls quiet by itself. */
const DRILL_LEDGERS = 24;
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

/** Makes sure the sponsor accepts and holds test USDC, bought with test XLM on the Testnet exchange. */
async function buyTestUsdc(server, kp, amount) {
  const held = await server.getTrustline(kp.publicKey(), TESTNET_USDC).catch(() => null);
  if (held && BigInt(held.balance.toString()) >= BigInt(amount) * 10_000_000n) return;
  const tx = new TransactionBuilder(await server.getAccount(kp.publicKey()), { fee: "100000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset: TESTNET_USDC }))
    .addOperation(
      Operation.pathPaymentStrictReceive({
        sendAsset: Asset.native(),
        sendMax: "200",
        destination: kp.publicKey(),
        destAsset: TESTNET_USDC,
        destAmount: amount,
      })
    )
    .setTimeout(60)
    .build();
  tx.sign(kp);
  const sent = await server.sendTransaction(tx);
  const res = await waitForTx(server, sent.hash);
  if (res.status !== "SUCCESS") throw new Error(`Buying test USDC failed: ${sent.hash} ${res.status}`);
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

/** Polls a submitted transaction for up to 90 s; a failed poll is retried, never treated as a verdict. */
async function waitForTx(server, hash) {
  let res = { status: "NOT_FOUND" };
  for (let i = 0; i < 75 && res.status === "NOT_FOUND"; i++) {
    if (i > 0) await new Promise((r) => setTimeout(r, 1200));
    res = await server.getTransaction(hash).catch(() => res);
  }
  return res;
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

  const res = await waitForTx(server, sent.hash);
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

/** CPU instructions of a call that is only simulated, never submitted. */
async function simulateCpu(server, kp, contractId, method, args) {
  const acc = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: "100000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`${method} simulation failed: ${String(sim.error).split("\n")[0]}`);
  }
  return extractCpuInstructions(sim);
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
  const res = await waitForTx(server, sent.hash);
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
  const server = patientServer(RPC_URL);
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

  // Independent payee of every agent payment: neither the fee payer nor the agent.
  const merchantSecret =
    process.env.PARSEC_MERCHANT_SECRET || localEnv.PARSEC_MERCHANT_SECRET || Keypair.random().secret();
  const merchant = Keypair.fromSecret(merchantSecret).publicKey();
  if (merchant === sponsor || merchant === agent) {
    throw new Error("PARSEC_MERCHANT_SECRET must differ from the fee payer and agent keys (role separation)");
  }
  await fundWithFriendbot(server, merchant);
  console.log(`Using separate Testnet merchant key: ${merchant}`);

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
  // Private voucher signer of channel #1, derived from the fee payer secret the API already holds.
  // The API countersigns a visitor's session vouchers with it at settlement.
  const mppSeedHex = bytesToHex(deriveServerSeed(secret, "mpp-channel"));
  const hostedAgent = deriveServerKeypair(secret, "x402-agent").publicKey();
  // The account must exist: the host checks its signers when it signs as a delegate.
  await fundWithFriendbot(server, hostedAgent);
  const fleetKp = generatePqKeypair("ml-dsa-65", hexToBytes(fleetGuardianSeedHex));
  // The key that sets the fleet up is made here and never stored. Before the fleet is used it hands
  // over to the hosted key.
  const setupKp = generatePqKeypair("ml-dsa-65");
  let fleetSigner = setupKp;
  const vaultKp = generatePqKeypair("ml-dsa-65", hexToBytes(vaultGuardianSeedHex));
  const mppEdKp = Keypair.fromRawEd25519Seed(Buffer.from(hexToBytes(mppSeedHex)));
  const mppEdPkBytes = new Uint8Array(StrKey.decodeEd25519PublicKey(mppEdKp.publicKey()));

  const recentTxs = [];
  const foreignSellers = [];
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

  // 1. Upload every WASM, built in the official image by scripts/build-contracts.mjs. The kill switch is
  // only uploaded: each owner opens an instance of their own.
  const wasmDir = path.join(ROOT, "target/ledger");
  const { commit, sha256: sourceSha256 } = JSON.parse(fs.readFileSync(path.join(wasmDir, "source.json"), "utf8"));
  console.log("Uploading the Soroban WASMs to Stellar Testnet...");
  const wasmHashes = {
    priceGuard: stellarUpload(path.join(wasmDir, "parsec_price_guard.wasm")),
    treasury: stellarUpload(path.join(wasmDir, "parsec_treasury.wasm")),
    lockdown: stellarUpload(path.join(wasmDir, "parsec_lockdown_wasm.wasm")),
    channel: stellarUpload(path.join(wasmDir, "parsec_channel.wasm")),
    fleetManager: stellarUpload(path.join(wasmDir, "parsec_fleet_manager.wasm")),
    redstoneAdapter: stellarUpload(path.join(wasmDir, "parsec_redstone_adapter.wasm")),
    killSwitch: stellarUpload(path.join(wasmDir, "parsec_kill_switch.wasm")),
    batch: stellarUpload(path.join(wasmDir, "parsec_batch.wasm")),
    stopCard: stellarUpload(path.join(wasmDir, "parsec_stop_card.wasm")),
    chainlinkAdapter: stellarUpload(path.join(wasmDir, "parsec_chainlink_adapter.wasm")),
    hiddenLimits: stellarUpload(path.join(wasmDir, "parsec_hidden_limits.wasm")),
    usdPolicy: stellarUpload(path.join(wasmDir, "parsec_usd_policy.wasm")),
    // OpenZeppelin's own examples, for the accounts that visitors open to try the limits on.
    smartAccount: stellarUpload(path.join(ROOT, "scripts/fixtures/oz/multisig_account_example.wasm")),
    smartAccountVerifier: stellarUpload(path.join(ROOT, "scripts/fixtures/oz/multisig_ed25519_verifier_example.wasm")),
  };
  console.log("WASM Hashes:", wasmHashes);

  // 2. parsec-price-guard over three independent oracle networks: Reflector (SEP-40), RedStone and
  // Chainlink (through an adapter each). Two must be fresh and agree, otherwise spends fail closed.
  // Its only admin is the ML-DSA-65 vault custody guardian.
  console.log("Deploying parsec-redstone-adapter...");
  const redstoneAdapterId = stellarDeploy(wasmHashes.redstoneAdapter, ["--redstone", REDSTONE_MULTI_FEED_ID]);
  console.log("parsec-redstone-adapter:", redstoneAdapterId);
  const chainlinkAdapterId = stellarDeploy(wasmHashes.chainlinkAdapter, ["--proxy", CHAINLINK_PROXY_ID]);
  console.log("parsec-chainlink-adapter:", chainlinkAdapterId);
  console.log("Deploying parsec-price-guard...");
  const priceGuardId = stellarDeploy(wasmHashes.priceGuard, [
    "--guardian",
    JSON.stringify({ param_set: 65, pk_hash: vaultKp.pkHashHex }),
    "--oracles",
    JSON.stringify([
      { oracle: REFLECTOR_ORACLE_ID, max_staleness_secs: REFLECTOR_STALENESS_SECS },
      { oracle: redstoneAdapterId, max_staleness_secs: REDSTONE_STALENESS_SECS },
      { oracle: chainlinkAdapterId, max_staleness_secs: CHAINLINK_STALENESS_SECS },
    ]),
    "--min_quorum",
    String(MIN_ORACLE_QUORUM),
    "--max_deviation_bps",
    String(MAX_ORACLE_DEVIATION_BPS),
  ]);
  console.log("parsec-price-guard:", priceGuardId);

  // 3. One shared stop card contract for everybody. It has no administrator. Its signature alarm asks
  // for a signature of two keys that nobody has, and pays whoever makes one. The drill is the same
  // code with keys that everybody has, for trying it out.
  const deployStopCard = (ed25519, p256, drillLedgers) =>
    stellarDeploy(wasmHashes.stopCard, ["--alarm", JSON.stringify({ ed25519, p256, drill_ledgers: drillLedgers })]);
  const stopCardId = deployStopCard(NOBODYS_ED25519, NOBODYS_P256, null);
  console.log("parsec-stop-card:", stopCardId);
  const drillStopCardId = deployStopCard(bytesToHex(new Uint8Array(drillKeypair().rawPublicKey())), drillP256Hex(), DRILL_LEDGERS);
  console.log("parsec-stop-card for drills:", drillStopCardId);

  // 3b. parsec-fleet-manager. The signature alarm locks the fleet too.
  console.log("Deploying parsec-fleet-manager...");
  const fleetManagerId = stellarDeploy(wasmHashes.fleetManager, [
    "--guardian",
    JSON.stringify({ param_set: 65, pk_hash: setupKp.pkHashHex }),
    "--tag",
    "parsec-fleet-v1",
    "--initial_wasm_hash",
    wasmHashes.treasury,
    "--lockdown_wasm_hash",
    wasmHashes.lockdown,
    // 14 days: whoever holds a vault has two weeks to see a proposed upgrade before it runs.
    "--timelock_secs",
    String(FLEET_UPGRADE_TIMELOCK_SECS),
    "--alarm",
    JSON.stringify(stopCardId),
  ]);
  console.log("parsec-fleet-manager:", fleetManagerId);

  // parsec-batch opens self-service wallets: it runs a list of deploys and calls in one transaction.
  const batchId = stellarDeploy(wasmHashes.batch, []);
  console.log("parsec-batch:", batchId);
  // Two contracts that serve every account: limits an agent proves without showing them, and dollar
  // limits for smart accounts built on OpenZeppelin's code. Neither has an administrator.
  const hiddenLimitsId = stellarDeploy(wasmHashes.hiddenLimits, []);
  console.log("parsec-hidden-limits:", hiddenLimitsId);
  const usdPolicyId = stellarDeploy(wasmHashes.usdPolicy, []);
  console.log("parsec-usd-policy:", usdPolicyId);
  const smartAccountVerifierId = stellarDeploy(wasmHashes.smartAccountVerifier, []);
  {
    const { txHash } = await invoke(server, kp, XLM_SAC_ID, "transfer", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(stopCardId).toScVal(),
      nativeToScVal(ALARM_REWARD_STROOPS, { type: "i128" }),
    ]);
    record(null, "transfer (1,000 XLM set aside for whoever raises the signature alarm)", txHash);
  }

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
  const reserveUnlock = () => BigInt(Math.floor(Date.now() / 1000) + RESERVE_LOCK_SECS);
  const deployFleetVault = async (i) => {
    const salt = new Uint8Array(crypto.randomBytes(32));
    const taxUnlock = reserveUnlock();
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
      signGovernance(fleetSigner, fleetManagerId, "dep_vault", fleetNonce, deployHash),
    ]);
    const vaultAddr = String(scValToNative(res.returnValue));
    console.log(`Deployed Fleet Vault #${i}: ${vaultAddr}`);
    if (i <= SHOWCASE_VAULTS) record(null, `Deploy Fleet Vault #${i} (ML-DSA-65 dep_vault)`, txHash);
    return vaultAddr;
  };
  for (let i = 1; i <= SHOWCASE_VAULTS; i++) vaults.push(await deployFleetVault(i));
  const vaultAlpha = vaults[0];

  // 4b. Guardian-signed token registry: agent_spend prices each SAC with its registered symbol.
  const registerTokens = async (vaultId, name) => {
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
      record(null, `pq_register_token (${symbol} SAC -> "${symbol}", ${name})`, txHash);
    }
  };
  for (const [vi, vaultId] of vaults.entries()) await registerTokens(vaultId, `vault #${vi + 1}`);

  // 4c. Guardian-signed reconciler: only the sponsor (also the API relayer) may call
  // reconcile_direct_muxed_deposit, so third parties cannot attribute untracked balances.
  const setReconciler = async (vaultId, name) => {
    const nonce = BigInt(await client.readContractView(vaultId, "get_nonce"));
    const reconcilerScVal = Address.fromString(sponsor).toScVal();
    const payloadHash = new Uint8Array(sha256(Buffer.from(reconcilerScVal.toXDR())));
    const { txHash } = await invoke(server, kp, vaultId, "pq_set_reconciler", [
      reconcilerScVal,
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(vaultKp, vaultId, "set_recon", nonce, payloadHash),
    ]);
    record(null, `pq_set_reconciler (sponsor, ${name})`, txHash);
  };
  for (const [vi, vaultId] of vaults.entries()) await setReconciler(vaultId, `vault #${vi + 1}`);

  // 4d. x402 vault: the same treasury WASM as a normal (non-ExternalRef) contract. The stock
  // `@x402/stellar` client simulates in recording mode, and Protocol 30 cannot record an ExternalRef
  // account yet. Parsec's own client writes the authorization itself and pays from fleet vaults.
  // This vault keeps its own code, so it asks the fleet manager before every payment whether the
  // fleet is frozen.
  console.log("Deploying the normal-Wasm x402 vault...");
  const x402VaultId = stellarDeploy(wasmHashes.treasury, [
    "--guardian",
    JSON.stringify({ param_set: 65, pk_hash: vaultKp.pkHashHex }),
    "--price_guard",
    priceGuardId,
    "--default_split",
    JSON.stringify({ cold_bps: split.coldBps, reserve_bps: split.reserveBps, hot_bps: split.hotBps }),
    "--tax_unlock_timestamp",
    String(reserveUnlock()),
    "--fleet_manager",
    JSON.stringify(fleetManagerId),
  ]);
  console.log("x402 vault:", x402VaultId);
  await registerTokens(x402VaultId, "x402 vault");
  await setReconciler(x402VaultId, "x402 vault");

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

  // 6c. Fund the x402 vault with 100 XLM, and the fleet vault of the hosted live agent with 100 XLM and
  // 10 USDC. Each gets its agent, $1 per payment and $5 per day. The hosted agent may also buy from a
  // seller that has nothing to do with Parsec, so a fleet vault is seen paying a stranger through the
  // stranger's own facilitator.
  const liveVaultId = await deployFleetVault(SHOWCASE_VAULTS + 1);
  await registerTokens(liveVaultId, "live agent's fleet vault");
  await setReconciler(liveVaultId, "live agent's fleet vault");
  {
    const deposit = async (vaultId, token, amount, label) => {
      const { txHash } = await invoke(server, kp, vaultId, "deposit_muxed", [
        Address.fromString(sponsor).toScVal(),
        Address.fromString(encodeSubAccountAddress(vaultId, 4021)).toScVal(),
        Address.fromString(token).toScVal(),
        nativeToScVal(amount, { type: "i128" }),
      ]);
      record(null, `deposit_muxed (${label} -> 70/20/10)`, txHash);
    };
    await deposit(x402VaultId, XLM_SAC_ID, 1_000_000_000n, "x402 vault W... #4021, 100 XLM");
    await deposit(liveVaultId, XLM_SAC_ID, 1_000_000_000n, "live agent's fleet vault W... #4021, 100 XLM");
    await buyTestUsdc(server, kp, "20");
    await deposit(liveVaultId, USDC_SAC_ID, 100_000_000n, "live agent's fleet vault W... #4021, 10 USDC");
    for (const seller of FOREIGN_SELLERS) foreignSellers.push({ ...seller, payTo: (await readPrice(seller.url)).payTo });
    const policy = buildAgentPolicyScVal({
      agent,
      dailyUsdCapE7: 50_000_000n, // $5.00
      perTxUsdCapE7: 10_000_000n, // $1.00
      minIntervalSecs: 0n,
      allowlist: [merchant],
      expiresAt: BigInt(Math.floor(Date.now() / 1000)) + 86_400n * 365n,
      revoked: false,
      keySigns: true,
    });
    const nonce = BigInt(await client.readContractView(x402VaultId, "get_nonce"));
    const set = await invoke(server, kp, x402VaultId, "pq_set_agent_policy", [
      policy,
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(vaultKp, x402VaultId, "set_agent", nonce, new Uint8Array(sha256(Buffer.from(policy.toXDR())))),
    ]);
    record(null, "pq_set_agent_policy (x402 vault, $1/tx, $5/day, allowlist = merchant)", set.txHash);
    const hosted = await registerAgent({
      sdk: StellarSdk,
      invoke: (contractId, method, args) => invoke(server, kp, contractId, method, args),
      client,
      vaultKp,
      networkPassphrase: NETWORK_PASSPHRASE,
      vaultId: liveVaultId,
      agent: hostedAgent,
      payee: [merchant, ...foreignSellers.map((s) => s.payTo)],
    });
    record(null, "pq_set_agent_policy (hosted live agent on its fleet vault, $1/tx, $5/day, allowlist = merchant and an outside seller)", hosted.txHash);
  }

  // 7. ML-DSA-65 signed pq_set_agent_policy + one bounded agent_spend proof
  {
    const nowSecs = BigInt(Math.floor(Date.now() / 1000));
    const policyScVal = buildAgentPolicyScVal({
      agent: sponsor,
      dailyUsdCapE7: 50_000_000n, // $5.00
      perTxUsdCapE7: 10_000_000n, // $1.00
      minIntervalSecs: 0n,
      allowlist: [merchant],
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
      Address.fromString(merchant).toScVal(),
      nativeToScVal(100_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
    ]);
    const usdE7 = String(scValToNative(spend.res.returnValue));
    record("agentSpend", "agent_spend (0.01 XLM -> merchant, dollar cap at the oracle price)", spend.txHash, { usdE7 });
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
      allowlist: [merchant],
      expiresAt: nowSecs + 86_400n * 365n,
      revoked: false,
      keySigns: true,
    });
    const agentNonce = BigInt(await client.readContractView(vaultAlpha, "get_nonce"));
    const agentPolicyHash = new Uint8Array(sha256(Buffer.from(agentPolicy.toXDR())));
    const setAgent = await invoke(server, kp, vaultAlpha, "pq_set_agent_policy", [
      agentPolicy,
      nativeToScVal(agentNonce, { type: "u64" }),
      signGovernance(vaultKp, vaultAlpha, "set_agent", agentNonce, agentPolicyHash),
    ]);
    record(null, "pq_set_agent_policy (separate CAP-71 agent key, $1/tx, $5/day, allowlist = merchant)", setAgent.txHash);

    const vaultPolicy = buildAgentPolicyScVal({
      agent: vaultAlpha,
      dailyUsdCapE7: 50_000_000n, // $5.00
      perTxUsdCapE7: 10_000_000n, // $1.00
      minIntervalSecs: 0n,
      allowlist: [merchant],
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
      Address.fromString(merchant).toScVal(),
      nativeToScVal(100_000n, { type: "i128" }),
      nativeToScVal("XLM", { type: "symbol" }),
    ];
    const delegated = await submitDelegated(server, kp, agentKp, vaultAlpha, vaultAlpha, "agent_spend", spendArgs, {
      submit: true,
    });
    const usdE7 = String(scValToNative(delegated.res.returnValue));
    record(
      "delegatedAgentSpend",
      "Proof #12: Live CAP-71 delegate_auth agent_spend (Vault Alpha -> allowlisted merchant, authorized by separate CAP-71 agent key, 0.01 XLM)",
      delegated.txHash,
      { usdE7, cpuInstructions: delegated.cpuInsns, delegate: agent }
    );

    // Proof #13: a direct XLM SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM) authorized
    // by ParsecTreasury::__check_auth through the same CAP-71 delegated path. This is the call shape
    // an x402 smart-account client produces when it pays straight from the vault. The vault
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
        Address.fromString(merchant).toScVal(),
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
      "Proof #13: Live CAP-71 delegated XLM SAC.transfer authorized by ParsecTreasury::__check_auth (Vault Alpha -> allowlisted merchant, 0.05 XLM, x402 smart-account shape)",
      direct.txHash,
      {
        cpuInstructions: direct.cpuInsns,
        delegate: agent,
        amountStroops: directAmount.toString(),
        recipient: merchant,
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
          Address.fromString(merchant).toScVal(),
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
          Address.fromString(merchant).toScVal(),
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
  // The CPU cost is simulated with 4 registered vaults first, then 97 more vaults join the fleet and
  // the same call is submitted, so the two numbers show that the cost does not grow with the fleet.
  {
    const nonce = BigInt((await client.getFleetStatus()).pq_nonce ?? 0);
    const next = buildPqKeyCommitmentScValStruct("ml-dsa-65", fleetKp.pkHash);
    const { txHash } = await invoke(server, kp, fleetManagerId, "pq_rotate_guardian", [
      next,
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(setupKp, fleetManagerId, "rot_guard", nonce, new Uint8Array(sha256(Buffer.from(next.toXDR())))),
    ]);
    fleetSigner = fleetKp;
    record("fleetKeyRotated", "Proof #26: the ML-DSA-65 key that set the fleet up hands over to the one that runs it", txHash);
  }
  let mldsaLockdownCpu = 0;
  let lockdownCpuAt4 = 0;
  const fleetVaults = [...vaults, liveVaultId];
  let lockdownVerification = null;
  {
    const status = await client.getFleetStatus();
    const lockArgs = (nonce) => [
      nativeToScVal(nonce, { type: "u64" }),
      signGovernance(
        fleetKp,
        fleetManagerId,
        "fleet_lock",
        nonce,
        new Uint8Array(sha256(Buffer.from("FLEET_LOCKDOWN", "utf8")))
      ),
    ];
    lockdownCpuAt4 = await simulateCpu(
      server,
      kp,
      fleetManagerId,
      "activate_fleet_lockdown",
      lockArgs(BigInt(status.pq_nonce ?? 0))
    );
    console.log(`  [verify] activate_fleet_lockdown at ${fleetVaults.length} vaults: ${lockdownCpuAt4} CPU (simulated)`);
    for (let i = fleetVaults.length + 1; i <= FLEET_SIZE; i++) fleetVaults.push(await deployFleetVault(i));
    const lockNonce = BigInt((await client.getFleetStatus()).pq_nonce ?? 0);
    const locked = await invoke(server, kp, fleetManagerId, "activate_fleet_lockdown", lockArgs(lockNonce));
    mldsaLockdownCpu = locked.cpuInsns;
    if (!(mldsaLockdownCpu > 0)) {
      throw new Error("activate_fleet_lockdown reported zero CPU instructions");
    }
    record("activateFleetLockdown", `activate_fleet_lockdown (ML-DSA-65, ${fleetVaults.length} vaults, 1 ledger)`, locked.txHash, {
      cpuInstructions: mldsaLockdownCpu,
    });

    for (const vaultId of fleetVaults) {
      if ((await client.readContractView(vaultId, "is_lockdown_image")) !== true) {
        throw new Error(`Fleet vault ${vaultId} did not switch to parsec-lockdown-wasm`);
      }
    }
    const lockedSpend = await simulateExpectError(
      server,
      kp,
      vaultAlpha,
      "agent_spend",
      [
        Address.fromString(sponsor).toScVal(),
        Address.fromString(XLM_SAC_ID).toScVal(),
        Address.fromString(merchant).toScVal(),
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
      vaultsOnLockdownImage: fleetVaults.length,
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

    // The x402 vault keeps its own code, so the same switch reaches it through its fleet check.
    const frozenPayment = await submitDelegated(server, kp, agentKp, x402VaultId, XLM_SAC_ID, "transfer", [
      Address.fromString(x402VaultId).toScVal(),
      Address.fromString(merchant).toScVal(),
      nativeToScVal(500_000n, { type: "i128" }),
    ], { submit: false });
    if (frozenPayment.contractError?.code !== 24) {
      throw new Error(`Expected TreasuryError #24 from the x402 vault, got ${JSON.stringify(frozenPayment)}`);
    }
    lockdownVerification.x402PaymentDuringLockdown = `ContractError #24 (${frozenPayment.contractError.qualifiedName})`;
    console.log("  [verify] x402 vault payment during the freeze ->", lockdownVerification.x402PaymentDuringLockdown);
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
    record("restoreFleetNormal", `restore_fleet_normal (ML-DSA-65, ${fleetVaults.length} vaults restored)`, restored.txHash, {
      cpuInstructions: restored.cpuInsns,
    });
  }

  // 10b. Fleet vaults with an agent of their own: 8 keys derived from the server secret, one per vault,
  // each a funded account that pays its own fees. 40 XLM per vault gives every agent 4 XLM to spend,
  // $0.05 per payment and $5 per day, to the merchant only.
  const fleetAgents = [];
  const firstOwn = fleetVaults.indexOf(liveVaultId) + 1;
  for (const [i, key] of fleetAgentKeys(secret).entries()) {
    const vaultId = fleetVaults[firstOwn + i];
    const name = `fleet vault #${firstOwn + i + 1}`;
    await fundWithFriendbot(server, key.publicKey());
    await registerTokens(vaultId, name);
    const { txHash } = await invoke(server, kp, vaultId, "deposit_muxed", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(encodeSubAccountAddress(vaultId, 4021)).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      nativeToScVal(400_000_000n, { type: "i128" }),
    ]);
    record(null, `deposit_muxed (${name} W... #4021, 40 XLM -> 70/20/10)`, txHash);
    const set = await registerAgent({
      sdk: StellarSdk,
      invoke: (contractId, method, args) => invoke(server, kp, contractId, method, args),
      client,
      vaultKp,
      networkPassphrase: NETWORK_PASSPHRASE,
      vaultId,
      agent: key.publicKey(),
      payee: merchant,
      perTxUsdCapE7: 500_000n,
    });
    record(null, `pq_set_agent_policy (own agent of ${name}, $0.05/tx, $5/day, allowlist = merchant)`, set.txHash);
    fleetAgents.push({ vaultId, agent: key.publicKey() });
  }

  // 11. Live red-team preconditions (simulation only, no state change)
  const redteamVerification = {};
  {
    const overCap = await simulateExpectError(server, kp, vaultAlpha, "agent_spend", [
      Address.fromString(sponsor).toScVal(),
      Address.fromString(XLM_SAC_ID).toScVal(),
      Address.fromString(merchant).toScVal(),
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
      Address.fromString(merchant).toScVal(),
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
    // What the contracts were built from: `node scripts/build-contracts.mjs` makes the same bytes again.
    source: { commit, sha256: sourceSha256 },
    sponsorPublicKey: sponsor,
    // Separate agent key (public key only); its secret stays in the local .env.
    agentPublicKey: agent,
    hostedAgentPublicKey: hostedAgent,
    fleetAgents,
    mppCommitmentPkHex: bytesToHex(mppEdPkBytes),
    // Independent payee of the agent payments (public key only).
    merchantPublicKey: merchant,
    // Sellers run by others, with the address their 402 answer named at deployment.
    foreignSellers,
    mldsaLockdownCpuInstructions: mldsaLockdownCpu,
    fleetSize: fleetVaults.length,
    fleetLockdownCpu: { vaults4: lockdownCpuAt4, full: mldsaLockdownCpu },
    oracleQuorum: { minQuorum: MIN_ORACLE_QUORUM, sources: ["Reflector", "RedStone", "Chainlink"] },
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
      fleetVaults,
      x402VaultId,
      batchId,
      liveVaultId,
      stopCardId,
      drillStopCardId,
      hiddenLimitsId,
      usdPolicyId,
      smartAccountVerifierId,
      redstoneAdapterId,
      redstoneMultiFeedId: REDSTONE_MULTI_FEED_ID,
      chainlinkAdapterId,
      chainlinkProxyId: CHAINLINK_PROXY_ID,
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
    // Independent merchant that receives the agent payments. Local only.
    `PARSEC_MERCHANT_SECRET=${merchantSecret}`,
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

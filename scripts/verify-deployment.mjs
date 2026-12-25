// Is the code on the ledger the code in this repository?
//
// Reads the Wasm hash of every deployed contract from Stellar Testnet and compares it with a local
// build. CI runs this on every push, right after `stellar contract build`.
//
// The build is reproducible per platform, not across platforms: the live contracts were built on
// Linux (ubuntu-latest, stellar 30.1.0), so a build on Windows or macOS gives other hashes.
//
// Usage: node scripts/build-contracts.mjs && node scripts/verify-deployment.mjs [--wasm-dir <dir>]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ParsecRpcClient, StellarSdk } from "../packages/sdk/dist/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/testnet.json"), "utf8"));
const client = new ParsecRpcClient({ rpcUrl: deploy.rpcUrl, networkPassphrase: deploy.networkPassphrase });
const { contracts: c } = deploy;

const dirArg = process.argv.indexOf("--wasm-dir");
const WASM_DIR = dirArg > 0 ? path.resolve(process.argv[dirArg + 1]) : path.join(ROOT, "target/ledger");
const built = (crate) => crypto.createHash("sha256").update(fs.readFileSync(path.join(WASM_DIR, `${crate}.wasm`))).digest("hex");

/** Wasm hash of a contract that carries its own code. */
async function onLedger(id) {
  const { entries } = await client.server.getLedgerEntries(new StellarSdk.Contract(id).getFootprint());
  const hash = entries[0]?.val?.contractData?.val?.instance?.executable?.wasmHash?.value;
  return hash ? Buffer.from(hash).toString("hex") : null;
}

const hex = (bytes) => Buffer.from(bytes).toString("hex");
const status = await client.readContractView(c.fleetManagerId, "get_fleet_status");
const fleet = { normal: hex(status.normal_wasm_hash), lockdown: hex(status.lockdown_wasm_hash) };
const rows = [
  ["price guard", "parsec_price_guard", await onLedger(c.priceGuardId)],
  ["fleet manager", "parsec_fleet_manager", await onLedger(c.fleetManagerId)],
  ["channel", "parsec_channel", await onLedger(c.channelId)],
  ["RedStone adapter", "parsec_redstone_adapter", await onLedger(c.redstoneAdapterId)],
  ["Chainlink adapter", "parsec_chainlink_adapter", await onLedger(c.chainlinkAdapterId)],
  ["hidden limits", "parsec_hidden_limits", await onLedger(c.hiddenLimitsId)],
  ["dollar limits policy", "parsec_usd_policy", await onLedger(c.usdPolicyId)],
  ["x402 vault", "parsec_treasury", await onLedger(c.x402VaultId)],
  ["batch", "parsec_batch", await onLedger(c.batchId)],
  ["stop card", "parsec_stop_card", await onLedger(c.stopCardId)],
  ["stop card for drills", "parsec_stop_card", await onLedger(c.drillStopCardId)],
  ["kill switch (opened per owner)", "parsec_kill_switch", deploy.wasmHashes.killSwitch],
  [`${deploy.fleetSize} fleet vaults, normal image`, "parsec_treasury", fleet.normal],
  [`${deploy.fleetSize} fleet vaults, freeze image`, "parsec_lockdown_wasm", fleet.lockdown],
];
let same = 0;
for (const [name, crate, live] of rows) {
  const local = built(crate);
  const ok = local === live;
  if (ok) same += 1;
  console.log(`${ok ? "same  " : "DIFFER"} ${name.padEnd(30)} ledger ${live} build ${local}`);
}
console.log(`${same}/${rows.length} contracts on Testnet match this build`);
process.exit(same === rows.length ? 0 : 1);

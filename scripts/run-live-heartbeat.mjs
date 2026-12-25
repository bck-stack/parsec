// Autonomous live guard heartbeat: N consecutive read-only checks of the live Testnet
// deployment, each fingerprinted with sha256(canonicalJson) and appended to
// deployments/live-runs.json. Nothing is signed or submitted, so 0 XLM is spent.
//
// Each run reads: Soroban RPC protocol + ledger, Reflector XLM and USDC through
// parsec-price-guard, Vault Alpha get_agent_policy + get_bucket_balances, agent_spend
// simulations for 2 XLM (allowed) and 20 XLM (TreasuryError #13), and
// parsec-fleet-manager get_fleet_status (NORMAL or LOCKDOWN).
//
// The runs are ten minutes apart, so they show the deployment over hours. Each one is written as soon
// as it is done.
//
// Usage: pnpm build && pnpm heartbeat --reset      (--reset after a new deployment)
//        node scripts/run-live-heartbeat.mjs --runs 15 [--interval-ms 600000] [--reset] [--dry-run]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const API_DIST = path.join(ROOT, "apps/api/dist");
const SDK_DIST = path.join(ROOT, "packages/sdk/dist/index.js");
const OUT_FILE = path.join(ROOT, "deployments/live-runs.json");
const MAX_RUNS_KEPT = 500;
const MAX_ATTEMPTS = 3;

function parseArgs(argv) {
  const args = { runs: 15, intervalMs: 600_000, reset: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--runs") args.runs = Number(argv[++i]);
    else if (a === "--interval-ms") args.intervalMs = Number(argv[++i]);
    else if (a === "--reset") args.reset = true;
    else if (a === "--dry-run") args.dryRun = true;
    else if (a === "--help" || a === "-h") {
      console.log("node scripts/run-live-heartbeat.mjs --runs 15 [--interval-ms 600000] [--reset] [--dry-run]");
      process.exit(0);
    } else throw new Error(`Unknown argument: ${a}`);
  }
  if (!Number.isInteger(args.runs) || args.runs < 1 || args.runs > 200) throw new Error("--runs must be an integer from 1 to 200");
  if (!Number.isInteger(args.intervalMs) || args.intervalMs < 0 || args.intervalMs > 600_000) {
    throw new Error("--interval-ms must be an integer from 0 to 600000");
  }
  return args;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const args = parseArgs(process.argv.slice(2));
  for (const file of [path.join(API_DIST, "relay.js"), path.join(API_DIST, "config.js"), SDK_DIST]) {
    if (!fs.existsSync(file)) throw new Error(`${path.relative(ROOT, file)} not found. Run pnpm build first.`);
  }
  process.chdir(ROOT);
  const sdk = await import(pathToFileURL(SDK_DIST).href);
  const { loadApiConfig } = await import(pathToFileURL(path.join(API_DIST, "config.js")).href);
  const { LiveStellarRelay } = await import(pathToFileURL(path.join(API_DIST, "relay.js")).href);
  const config = loadApiConfig();
  const relay = new LiveStellarRelay(config);
  const c = config.deployment.contracts;

  let existing = [];
  if (!args.reset && fs.existsSync(OUT_FILE)) {
    const prior = JSON.parse(fs.readFileSync(OUT_FILE, "utf8"));
    existing = Array.isArray(prior.runs) ? prior.runs : [];
    const invalid = existing.filter((r) => !sdk.verifyLiveGuardRun(r).valid).length;
    if (invalid > 0) throw new Error(`${invalid} existing run(s) in deployments/live-runs.json fail fingerprint verification`);
  }

  console.log(`Parsec live guard heartbeat: ${args.runs} read-only runs on Stellar Testnet (0 XLM), ${existing.length} already recorded`);
  const fresh = [];
  let failures = 0;
  /** Writes what there is so far. */
  const save = () => {
    const runs = [...existing, ...fresh].slice(-MAX_RUNS_KEPT);
    const doc = {
      schema: "parsec-live-runs/v1",
      description:
        "Consecutive read-only live guard checks of the Parsec Stellar Testnet deployment (pnpm heartbeat). Nothing was signed or submitted; 0 XLM spent.",
      network: config.deployment.network || "testnet",
      rpcUrl: config.rpcUrl,
      contracts: { vaultAlpha: c.treasuryVaults[0], priceGuard: c.priceGuardId, fleetManager: c.fleetManagerId },
      fingerprint: { algorithm: "SHA-256", canonicalization: sdk.CANONICALIZATION_NOTE, fields: sdk.HEARTBEAT_FINGERPRINT_FIELDS },
      generatedAt: new Date().toISOString(),
      runCount: runs.length,
      verifiedCount: runs.filter((r) => r.verified).length,
      runs,
    };
    const invalid = runs.filter((r) => !sdk.verifyLiveGuardRun(r).valid).length;
    if (invalid > 0) throw new Error(`${invalid} run(s) fail fingerprint re-verification; not writing`);

    if (!args.dryRun) fs.writeFileSync(OUT_FILE, `${JSON.stringify(doc, null, 2)}\n`);
  };

  for (let i = 0; i < args.runs; i++) {
    let run = null;
    let lastErr = null;
    for (let attempt = 1; attempt <= MAX_ATTEMPTS && !run; attempt++) {
      try {
        const obs = await relay.observeGuard("heartbeat-script");
        run = sdk.finalizeLiveGuardRun(obs, existing.length + fresh.length + 1);
      } catch (err) {
        lastErr = err;
        if (attempt < MAX_ATTEMPTS) await sleep(2000 * attempt);
      }
    }
    if (!run) {
      failures += 1;
      console.error(`FAIL  run ${i + 1}/${args.runs}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
    } else {
      fresh.push(run);
      if (!run.verified) failures += 1;
      const failed = run.checks.filter((ch) => !ch.pass).map((ch) => `${ch.name}: ${ch.detail}`);
      console.log(
        `${run.verified ? "PASS" : "FAIL"}  #${String(run.run).padStart(3)}  ledger ${run.latestLedger}  XLM $${run.prices.XLM.priceUsd.toFixed(4)}  USDC $${run.prices.USDC.priceUsd.toFixed(4)}  ${run.passed}/${run.total}  ${run.elapsedMs} ms  sha256 ${run.fingerprint}${failed.length ? `  [${failed.join("; ")}]` : ""}`
      );
    }
    save();
    if (i < args.runs - 1 && args.intervalMs > 0) await sleep(args.intervalMs);
  }

  const verifiedFresh = fresh.filter((r) => r.verified).length;
  console.log(`${verifiedFresh}/${args.runs} new runs verified${failures === 0 ? " (100% PASS)" : ""}, 0 XLM spent`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});

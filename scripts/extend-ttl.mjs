// TTL guard for the live Parsec Testnet deployment.
//
// Reads deployments/testnet.json, inspects the live-until ledger of every contract instance,
// their WASM code entries, and the persistent contract data the demo depends on (vault bucket
// balances, sub-account totals, agent policies, active channel state, fleet vault registry). Every
// entry below the safety horizon is extended with ExtendFootprintTTL transactions signed by the
// parsec-dev sponsor account; entries with enough TTL are left alone and data entries that were
// never written are reported and skipped. Testnet rent for WASM code is high and a transaction
// fee is a uint32 (at most about 429 XLM), so WASM entries are extended one by one, in fee-capped
// slices. Finally the sponsor is topped up through Friendbot account merges until it holds at
// least --min-sponsor-xlm.
//
// Usage: node scripts/extend-ttl.mjs [--dry-run] [--max-total-xlm=150000] [--min-ledgers=1050000] [--min-sponsor-xlm=5000]
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StellarSdk } from "../packages/sdk/dist/index.js";
import { requiredTargets, dataTargets, readLiveUntil } from "./lib/ttl-targets.mjs";
import { patientServer } from "./lib/patient-server.mjs";

const { Horizon, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, rpc } = StellarSdk;

const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const ENV_PATH = path.join(ROOT, ".env");
const HORIZON_URL = process.env.STELLAR_HORIZON_URL || "https://horizon-testnet.stellar.org";
const FRIENDBOT_URL = "https://friendbot.stellar.org";

/**
 * Minimum remaining TTL accepted without extending: about 60 days at 5 s per ledger. Testnet
 * `max_entry_ttl` (CONFIG_SETTING_STATE_ARCHIVAL) is 3,110,400 ledgers (about 180 days), so this
 * stays well inside the network limit.
 */
const minArg = process.argv.find((a) => a.startsWith("--min-ledgers="));
const MIN_REMAINING_LEDGERS = minArg ? Number(minArg.split("=")[1]) : 1_050_000;
/** TTL requested when an entry is extended (a small margin above the minimum). */
const EXTEND_TO_LEDGERS = MIN_REMAINING_LEDGERS + 5_000;
/** Below this native balance the sponsor is topped up mid-run through a Friendbot merge. */
const MIN_SPONSOR_XLM = 100;
const minSponsorArg = process.argv.find((a) => a.startsWith("--min-sponsor-xlm="));
/** Balance the sponsor should hold when the run ends (the hosted demo pays from it). */
const TARGET_SPONSOR_XLM = minSponsorArg ? Number(minSponsorArg.split("=")[1]) : 5_000;
const MAX_TOPUP_MERGES = 5;
const SECONDS_PER_LEDGER = 5;
/** A transaction fee is a uint32 (at most 429.4967295 XLM), so large rent is paid in slices. */
const MAX_RESOURCE_FEE_STROOPS = 4_000_000_000n;
const FEE_BUFFER_PERCENT = 2n;
const INCLUSION_FEE_STROOPS = 100_000;

const DRY_RUN = process.argv.includes("--dry-run");
const maxTotalArg = process.argv.find((a) => a.startsWith("--max-total-xlm="));
/**
 * Upper bound on the total Testnet XLM this run may spend on rent. Rent grows with the horizon:
 * the 31-day run cost about 49,500 XLM, so a fresh deployment to 60 days needs roughly twice that.
 */
const MAX_TOTAL_XLM = maxTotalArg ? Number(maxTotalArg.split("=")[1]) : 150_000;

function readEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  for (const line of fs.readFileSync(filePath, "utf8").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) continue;
    out[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function getStellarCliSecret(alias) {
  const cargoBin = path.join(process.env.USERPROFILE || process.env.HOME || "", ".cargo", "bin");
  const env = { ...process.env, PATH: `${cargoBin}${path.delimiter}${process.env.PATH || ""}` };
  for (const k of Object.keys(env)) {
    if (k.startsWith("STELLAR_")) delete env[k];
  }
  return execFileSync("stellar", ["keys", "secret", alias], { cwd: os.tmpdir(), encoding: "utf8", env }).trim();
}

function loadSponsor(expectedPublicKey) {
  const localEnv = readEnvFile(ENV_PATH);
  const secret =
    process.env.PARSEC_FEE_PAYER_SECRET || localEnv.PARSEC_FEE_PAYER_SECRET || getStellarCliSecret("parsec-dev");
  const kp = Keypair.fromSecret(secret);
  if (expectedPublicKey && kp.publicKey() !== expectedPublicKey) {
    throw new Error(`Sponsor key mismatch: expected ${expectedPublicKey}, got ${kp.publicKey()}`);
  }
  return kp;
}

async function nativeBalanceXlm(publicKey) {
  const res = await fetch(`${HORIZON_URL}/accounts/${publicKey}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`Horizon account lookup returned HTTP ${res.status}`);
  const body = await res.json();
  const native = body.balances.find((b) => b.asset_type === "native");
  return Number(native?.balance ?? 0);
}

/** Funds a throwaway account with Friendbot, then merges it into the sponsor. */
async function friendbotMergeTopUp(sponsorPublicKey, networkPassphrase) {
  const temp = Keypair.random();
  const fb = await fetch(`${FRIENDBOT_URL}/?addr=${encodeURIComponent(temp.publicKey())}`, {
    signal: AbortSignal.timeout(30_000),
  });
  if (!fb.ok) throw new Error(`Friendbot returned HTTP ${fb.status}`);
  const horizon = new Horizon.Server(HORIZON_URL);
  const account = await horizon.loadAccount(temp.publicKey());
  const tx = new TransactionBuilder(account, { fee: "1000", networkPassphrase })
    .addOperation(Operation.accountMerge({ destination: sponsorPublicKey }))
    .setTimeout(60)
    .build();
  tx.sign(temp);
  const sent = await horizon.submitTransaction(tx);
  return sent.hash;
}

function describeTtl(liveUntil, latest) {
  if (liveUntil === null) return { remaining: null, days: null };
  const remaining = liveUntil - latest;
  return { remaining, days: Number(((remaining * SECONDS_PER_LEDGER) / 86_400).toFixed(1)) };
}

async function readTtls(server, targets) {
  return readLiveUntil(server, targets);
}

function printTable(targets, ttl, latest, title) {
  console.log(`\n${title} (latest ledger ${latest}, horizon ${MIN_REMAINING_LEDGERS.toLocaleString("en-US")} ledgers)`);
  const rows = targets.map((t, i) => {
    const { remaining, days } = describeTtl(ttl[i], latest);
    return {
      entry: t.name,
      kind: t.kind,
      ref: `${t.ref.slice(0, 8)}...${t.ref.slice(-6)}`,
      liveUntil: ttl[i] ?? "MISSING",
      remaining: remaining ?? "-",
      days: days ?? "-",
      status: ttl[i] === null ? "MISSING" : remaining >= MIN_REMAINING_LEDGERS ? "OK" : "LOW",
    };
  });
  console.table(rows);
  return rows;
}

/** Friendbot-merges into the sponsor until it holds at least TARGET_SPONSOR_XLM. */
async function topUpSponsor(publicKey, networkPassphrase) {
  let balance = await nativeBalanceXlm(publicKey);
  const hashes = [];
  console.log(`\nSponsor ${publicKey} balance: ${balance.toFixed(2)} XLM (target >= ${TARGET_SPONSOR_XLM} XLM)`);
  if (balance >= TARGET_SPONSOR_XLM) return { balance, hashes };
  if (DRY_RUN) {
    console.log(`--dry-run: would top up about ${(TARGET_SPONSOR_XLM - balance).toFixed(2)} XLM through Friendbot merges.`);
    return { balance, hashes };
  }
  for (let i = 0; i < MAX_TOPUP_MERGES && balance < TARGET_SPONSOR_XLM; i++) {
    const hash = await friendbotMergeTopUp(publicKey, networkPassphrase);
    hashes.push(hash);
    balance = await nativeBalanceXlm(publicKey);
    console.log(`  Friendbot merge top-up ${hashes.length}: ${hash} (balance ${balance.toFixed(2)} XLM)`);
  }
  if (balance < TARGET_SPONSOR_XLM) {
    throw new Error(`Sponsor balance ${balance} XLM is still below ${TARGET_SPONSOR_XLM} XLM after ${hashes.length} merges`);
  }
  return { balance, hashes };
}

async function main() {
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const server = patientServer(deploy.rpcUrl);
  const required = requiredTargets(deploy);
  const candidates = dataTargets(deploy);

  const probe = await readTtls(server, [...required, ...candidates]);
  const missing = required.filter((_, i) => probe.ttl[i] === null);
  if (missing.length > 0) {
    throw new Error(
      `Entries not found on-chain (archived or wrong ID): ${missing.map((t) => t.name).join(", ")}. Restore them before extending.`
    );
  }
  const absentData = candidates.filter((_, i) => probe.ttl[required.length + i] === null);
  const targets = [...required, ...candidates.filter((_, i) => probe.ttl[required.length + i] !== null)];
  console.log(
    `Tracking ${required.length} instance/WASM entries and ${targets.length - required.length} persistent data entries; ${absentData.length} candidate data keys were never written and are skipped.`
  );

  const before = await readTtls(server, targets);
  printTable(targets, before.ttl, before.latest, "Current TTL");

  const lowEntries = targets.filter((_, i) => before.ttl[i] - before.latest < MIN_REMAINING_LEDGERS);
  const txHashes = [];
  let totalFeeStroops = 0n;
  let mergeCount = 0;
  if (lowEntries.length === 0) {
    console.log(`\nAll ${targets.length} entries already live for at least ${MIN_REMAINING_LEDGERS} ledgers. Nothing to extend.`);
    await topUpSponsor(deploy.sponsorPublicKey, deploy.networkPassphrase);
    return;
  }
  console.log(`\n${lowEntries.length} of ${targets.length} entries are below the horizon: ${lowEntries.map((t) => t.name).join(", ")}`);
  // Instances first (cheap and required by every call), then persistent data, then WASM code.
  const low = [...grouped(lowEntries.filter((t) => t.kind === "instance")), ...grouped(lowEntries.filter((t) => t.kind === "data")), ...lowEntries.filter((t) => t.kind === "code").flatMap((t) => grouped([t]))];
  let estimate = 0;
  for (const target of low) {
    const sim = await simulateExtend(server, deploy.sponsorPublicKey, deploy, target, EXTEND_TO_LEDGERS);
    const xlm = Number(sim.minResourceFee) / 1e7;
    estimate += xlm;
    console.log(`  estimated rent for ${target.name} to ${EXTEND_TO_LEDGERS} ledgers: ${xlm.toFixed(2)} XLM`);
  }
  console.log(`Estimated total rent: ${estimate.toFixed(2)} XLM (limit ${MAX_TOTAL_XLM} XLM)`);
  if (DRY_RUN) {
    console.log("--dry-run: no transaction submitted.");
    await topUpSponsor(deploy.sponsorPublicKey, deploy.networkPassphrase);
    return;
  }
  if (estimate * 1.03 > MAX_TOTAL_XLM) {
    throw new Error(`Estimated rent exceeds --max-total-xlm=${MAX_TOTAL_XLM}; nothing submitted.`);
  }
  const sponsor = loadSponsor(deploy.sponsorPublicKey);
  console.log(`Sponsor ${sponsor.publicKey()} balance: ${await nativeBalanceXlm(sponsor.publicKey())} XLM`);

  for (const target of low) {
    for (let step = 1, failures = 0; ; step++) {
      try {
        const done = await extendStep(target, step);
        if (done) break;
        failures = 0;
      } catch (err) {
        // Transient network errors are retried; every step re-reads the live TTL first, so a retry
        // never extends twice.
        const message = err instanceof Error ? err.message : String(err);
        if (failures >= 4 || !/fetch failed|ECONNRESET|ETIMEDOUT|timeout|socket|network|50[234]/i.test(message)) throw err;
        failures += 1;
        step -= 1;
        console.log(`  ${target.name}: transient error (${message}), retry ${failures}/4 in 5 s`);
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  }

  async function extendStep(target, step) {
    {
      const { latest, ttl } = await readTtls(server, target.entries);
      const liveUntil = Math.min(...ttl);
      // Skip entries that already meet the horizon; once an entry is being extended in slices,
      // keep going to the full target so it does not stop just above the horizon.
      const remaining = liveUntil - latest;
      if (step === 1 ? remaining >= MIN_REMAINING_LEDGERS : remaining >= EXTEND_TO_LEDGERS - 1_000) return true;

      // Probe the full extension; if it exceeds the per-transaction fee cap, extend in slices.
      let extendTo = EXTEND_TO_LEDGERS;
      let sim = await simulateExtend(server, deploy.sponsorPublicKey, deploy, target, extendTo);
      const fullFee = BigInt(sim.minResourceFee);
      if (fullFee > MAX_RESOURCE_FEE_STROOPS) {
        const ledgersAdded = BigInt(latest + extendTo - liveUntil);
        const feePerLedger = fullFee / ledgersAdded + 1n;
        const sliceLedgers = Number((MAX_RESOURCE_FEE_STROOPS * 95n) / 100n / feePerLedger);
        extendTo = liveUntil - latest + sliceLedgers;
        sim = await simulateExtend(server, deploy.sponsorPublicKey, deploy, target, extendTo);
      }
      const resourceFee = (BigInt(sim.minResourceFee) * (100n + FEE_BUFFER_PERCENT)) / 100n;
      const feeXlm = Number(resourceFee) / 1e7;

      if (Number(totalFeeStroops + resourceFee) / 1e7 > MAX_TOTAL_XLM) {
        throw new Error(
          `Stopping: total rent would exceed --max-total-xlm ${MAX_TOTAL_XLM} XLM. Re-run with a higher limit to continue (progress is kept on-chain).`
        );
      }
      const balance = await nativeBalanceXlm(sponsor.publicKey());
      if (balance < feeXlm + MIN_SPONSOR_XLM) {
        const mergeHash = await friendbotMergeTopUp(sponsor.publicKey(), deploy.networkPassphrase);
        mergeCount += 1;
        console.log(`  Friendbot merge top-up #${mergeCount}: ${mergeHash} (balance ${await nativeBalanceXlm(sponsor.publicKey())} XLM)`);
      }

      const hash = await submitExtend(server, sponsor, deploy, target, extendTo, sim, resourceFee);
      totalFeeStroops += resourceFee;
      txHashes.push(hash);
      const after = await readTtls(server, target.entries);
      const until = Math.min(...after.ttl);
      console.log(
        `  ${target.name} step ${step}: extendTo ${extendTo} -> liveUntil ${until} (${until - after.latest} ledgers left), rent fee ${feeXlm.toFixed(2)} XLM, tx ${hash}`
      );
      return false;
    }
  }

  const after = await readTtls(server, targets);
  const rows = printTable(targets, after.ttl, after.latest, "TTL after extension");
  console.log(
    `\n${txHashes.length} ExtendFootprintTTL transactions, ${(Number(totalFeeStroops) / 1e7).toFixed(2)} XLM rent budget, ${mergeCount} Friendbot merge top-ups.`
  );
  if (txHashes.length > 0) {
    console.log(`First tx: https://stellar.expert/explorer/testnet/tx/${txHashes[0]}`);
    console.log(`Last tx:  https://stellar.expert/explorer/testnet/tx/${txHashes[txHashes.length - 1]}`);
  }
  const stillLow = rows.filter((r) => r.status !== "OK");
  if (stillLow.length > 0) {
    throw new Error(`Entries still below the horizon: ${stillLow.map((r) => r.entry).join(", ")}`);
  }
  const topUp = await topUpSponsor(sponsor.publicKey(), deploy.networkPassphrase);
  console.log(`Final sponsor balance: ${topUp.balance.toFixed(2)} XLM (${topUp.hashes.length} final top-up merges)`);
}

/** One transaction extends up to 40 cheap entries. */
function grouped(entries, size = 40) {
  const out = [];
  for (let i = 0; i < entries.length; i += size) {
    const part = entries.slice(i, i + size);
    out.push({ name: part.length === 1 ? part[0].name : `${part[0].name} to ${part.at(-1).name} (${part.length} entries)`, entries: part });
  }
  return out;
}

async function simulateExtend(server, sponsorPublicKey, deploy, target, extendTo) {
  const account = await server.getAccount(sponsorPublicKey);
  const tx = buildExtendTx(account, deploy, target, extendTo, new SorobanDataBuilder().setReadOnly(target.entries.map((e) => e.key)).build(), "100");
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    throw new Error(`ExtendFootprintTTL simulation failed for ${target.name}: ${sim.error}`);
  }
  return sim;
}

function buildExtendTx(account, deploy, target, extendTo, sorobanData, fee) {
  return new TransactionBuilder(account, { fee, networkPassphrase: deploy.networkPassphrase })
    .setSorobanData(sorobanData)
    .addOperation(Operation.extendFootprintTtl({ extendTo }))
    .setTimeout(90)
    .build();
}

/** The network may drop a transaction that it accepted into its queue. Extending twice is harmless, so it is built again. */
async function submitExtend(...args) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await submitExtendOnce(...args);
    } catch (e) {
      if (attempt === 3 || !/NOT_FOUND|TRY_AGAIN_LATER/.test(String(e))) throw e;
      console.log(`  ${e.message}; trying again`);
    }
  }
}

async function submitExtendOnce(server, sponsor, deploy, target, extendTo, sim, resourceFee) {
  const account = await server.getAccount(sponsor.publicKey());
  // The resource fee carries a small buffer because rent is charged at the ledger the tx applies in.
  const sorobanData = sim.transactionData.setResourceFee(resourceFee).build();
  const tx = buildExtendTx(account, deploy, target, extendTo, sorobanData, String(INCLUSION_FEE_STROOPS));
  tx.sign(sponsor);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "TRY_AGAIN_LATER") throw new Error(`sendTransaction for ${target.name}: TRY_AGAIN_LATER`);
  if (sent.status === "ERROR") {
    throw new Error(`sendTransaction rejected for ${target.name}: ${JSON.stringify(sent.errorResult)}`);
  }
  let final = await server.getTransaction(sent.hash);
  for (let i = 0; i < 40 && final.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1500));
    final = await server.getTransaction(sent.hash);
  }
  if (final.status !== "SUCCESS") {
    throw new Error(`ExtendFootprintTTL tx ${sent.hash} for ${target.name} ended with status ${final.status}`);
  }
  return sent.hash;
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

// Proof #15: eight agents pay at the same time from their own fleet vaults, one ML-DSA-65 signature
// stops all of them, and the ledger numbers show it.
//
// Starts the Parsec API on a free local port and uses the same routes as the web page:
//   1. POST /api/fleet/agents/run     -> every agent pays 0.01 XLM again and again
//   2. POST /api/qday/lockdown        -> one transaction to the fleet manager
//   3. every agent is refused (#100), and no payment is in a later ledger than the order
//   4. POST /api/qday/restore         -> every agent pays again
//
// Needs PARSEC_FEE_PAYER_SECRET and PARSEC_FLEET_GUARDIAN_SEED_HEX from the local .env. The proof is
// written to deployments/testnet.json as `proofs.fleetAgentsFreeze`.
//
// With --replay it records a longer run for the first screen of the web app instead: the wallets pay for
// eight ledgers, the order stops them, and nothing is written but apps/web/src/recorded-run.json.
//
// Usage: node --env-file=.env scripts/prove-fleet-freeze.mjs [--replay]
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const REPLAY_PATH = path.join(ROOT, "apps/web/src/recorded-run.json");
const REPLAY = process.argv.includes("--replay");
const load = (rel) => import(pathToFileURL(path.join(ROOT, "apps/api/dist", rel)).href);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

async function main() {
  process.chdir(ROOT);
  const { createApp } = await load("app.js");
  const { loadApiConfig } = await load("config.js");
  const { LiveStellarRelay } = await load("relay.js");
  const config = loadApiConfig();
  const app = createApp({ config, relay: new LiveStellarRelay(config), telegramSender: null });
  const http = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  const base = `http://127.0.0.1:${http.address().port}`;
  const post = async (route, body = {}) => {
    const res = await fetch(base + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const json = await res.json();
    assert(res.ok, `${route}: HTTP ${res.status} ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  };
  const view = async () => (await fetch(`${base}/api/fleet/agents`)).json();
  /** Polls the run until `done` holds, for at most 50 seconds. */
  const until = async (what, done) => {
    for (let i = 0; i < 50; i++) {
      const v = await view();
      if (v.run && done(v.run)) return v.run;
      await sleep(1000);
    }
    throw new Error(`timed out: ${what} ${JSON.stringify((await view()).run)}`);
  };

  let frozen = false;
  try {
    assert((await view()).enabled, "the fleet agents are not enabled: run pnpm deploy:testnet and keep its .env");
    await post("/api/fleet/agents/run");
    const ledgers = (r) => new Set(r.agents.flatMap((a) => a.marks.map((m) => m.ledger))).size;
    await until("every agent pays", (r) => r.agents.every((a) => a.paid >= 1) && (!REPLAY || ledgers(r) >= 8));
    const freeze = await post("/api/qday/lockdown", { useDemoGuardian: true });
    frozen = true;
    const stopped = await until("every agent is refused", (r) => r.agents.every((a) => a.refusal?.code === 100));
    const caught = stopped.agents.filter((a) => a.refusal.txHash).length;
    assert(caught > 0 || REPLAY, "no payment was on its way when the freeze arrived, so no refusal is on the ledger; run this again");
    const lastPaidLedger = Math.max(...stopped.agents.map((a) => a.lastLedger));
    assert(lastPaidLedger <= freeze.ledger, `a payment in ledger ${lastPaidLedger} came after the freeze in ${freeze.ledger}`);
    console.log(`Freeze ${freeze.txHash} in ledger ${freeze.ledger}: ${stopped.payments} payments before it, the last in ledger ${lastPaidLedger}, ${stopped.agents.length} agents refused with #100, ${caught} of them by a failed transaction on the ledger`);
    if (REPLAY) {
      // Let every wallet ask a few times more, then keep the run as it was.
      const done = await until("the run ends", (r) => !r.running);
      await post("/api/qday/restore", { useDemoGuardian: true });
      frozen = false;
      const late = done.agents.flatMap((a) => a.marks).filter((m) => m.paid && m.ledger > freeze.ledger);
      assert(late.length === 0, `${late.length} payments came after the order`);
      const replay = { at: done.startedAt, order: { txHash: freeze.txHash, ledger: freeze.ledger }, wallets: done.agents.map((a) => ({ vaultId: a.vaultId, marks: a.marks })) };
      fs.writeFileSync(REPLAY_PATH, JSON.stringify(replay, null, 1) + "\n", "utf8");
      return;
    }
    const paidBefore = stopped.agents.map((a) => a.paid);
    const restore = await post("/api/qday/restore", { useDemoGuardian: true });
    frozen = false;
    await until("every agent pays again", (r) => r.agents.every((a, i) => a.paid > paidBefore[i])).catch((e) => console.warn(`after the restore: ${e.message}`));

    const proof = {
      label: `Proof #15: ${stopped.agents.length} agents paying from their own fleet vaults, stopped by one ML-DSA-65 order`,
      txHash: freeze.txHash,
      explorerUrl: freeze.explorerUrl,
      timestamp: new Date().toISOString(),
      ledger: freeze.ledger,
      cpuInstructions: freeze.cpuInstructions,
      paymentsBefore: stopped.payments,
      lastPaidLedger,
      restoreTxHash: restore.txHash,
      agents: stopped.agents.map((a) => ({ vaultId: a.vaultId, agent: a.agent, payments: a.paid, lastPaymentTx: a.lastTxHash, lastPaymentLedger: a.lastLedger, refusal: `ContractError #${a.refusal.code}`, failedTx: a.refusal.txHash })),
    };
    const doc = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
    doc.proofs.fleetAgentsFreeze = proof;
    doc.recentTxs = [{ label: proof.label, txHash: proof.txHash, explorerUrl: proof.explorerUrl, timestamp: proof.timestamp }, ...(doc.recentTxs ?? [])];
    fs.writeFileSync(DEPLOY_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
  } finally {
    // The hosted site uses the same fleet: never leave it stopped.
    if (frozen) await post("/api/qday/restore", { useDemoGuardian: true });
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

// One-command verifier: checks the live Testnet deployment, the recorded proofs, the
// offline recovery bundle, the committed live guard heartbeat log, and the discovery, stats
// and stats-view routes of a temporary API instance.
// Read-only: nothing is submitted and 0 XLM is spent. Exits 0 only when every check passes.
//
// Usage: node scripts/verify-all.mjs   (or: pnpm verify:live)
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = path.resolve(import.meta.dirname, "..");
const API_DIST = path.join(ROOT, "apps/api/dist");
const SDK_DIST = path.join(ROOT, "packages/sdk/dist/index.js");
const RECOVERY_HTML = path.join(ROOT, "recovery/parsec-recovery.html");
const LIVE_RUNS = path.join(ROOT, "deployments/live-runs.json");
const WEB_ASSETS = path.join(ROOT, "apps/web/dist/assets");
const MIN_RECORDED_RUNS = 15;
const HORIZON_URL = process.env.STELLAR_HORIZON_URL || "https://horizon-testnet.stellar.org";

const P30_CONTROLS = path.join(ROOT, "deployments/p30-bug-controls.json");
/** TTL floor (about 7 days); pnpm extend:ttl keeps entries near 1,050,000+ ledgers (about 60 days). */
const MIN_TTL_LEDGERS = 120_960;
const USDC_DEPEG_TOLERANCE = 0.02;
const CDN_HOST_RE = /(unpkg\.com|cdn\.jsdelivr\.net|cdnjs\.cloudflare\.com|ajax\.googleapis\.com|fonts\.googleapis\.com|esm\.sh|skypack\.dev)/i;

const results = [];

async function check(name, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: String(detail ?? ""), ms: Date.now() - started });
  } catch (err) {
    results.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err), ms: Date.now() - started });
  }
}

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function short(val, head = 8, tail = 6) {
  return val.length <= head + tail + 3 ? val : `${val.slice(0, head)}...${val.slice(-tail)}`;
}

async function txStatus(server, hash) {
  try {
    const tx = await server.getTransaction(hash);
    if (tx.status === "SUCCESS" || tx.status === "FAILED") return { status: tx.status, ledger: tx.ledger, via: "rpc" };
  } catch {
    // fall back to Horizon below
  }
  const res = await fetch(`${HORIZON_URL}/transactions/${hash}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) return { status: `HTTP ${res.status}`, ledger: null, via: "horizon" };
  const body = await res.json();
  return { status: body.successful ? "SUCCESS" : "FAILED", ledger: body.ledger, via: "horizon" };
}

async function startTemporaryApi() {
  for (const file of ["app.js", "config.js", "relay.js"]) {
    if (!fs.existsSync(path.join(API_DIST, file))) {
      throw new Error(`apps/api/dist/${file} not found. Run pnpm build first.`);
    }
  }
  process.chdir(ROOT);
  const { createApp } = await import(pathToFileURL(path.join(API_DIST, "app.js")).href);
  const { loadApiConfig } = await import(pathToFileURL(path.join(API_DIST, "config.js")).href);
  const { LiveStellarRelay } = await import(pathToFileURL(path.join(API_DIST, "relay.js")).href);
  const config = loadApiConfig();
  const app = createApp({ config, relay: new LiveStellarRelay(config), telegramSender: null });
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
    s.once("error", reject);
  });
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () =>
      new Promise((r) => {
        server.close(() => r());
        server.closeAllConnections?.();
      }),
  };
}

async function main() {
  assert(fs.existsSync(SDK_DIST), "packages/sdk/dist not found. Run pnpm build first.");
  const { StellarSdk, ParsecRpcClient, buildPqWithdrawPayloadHash, bytesToHex, statsPayloadHash, verifyLiveGuardRun } = await import(
    pathToFileURL(SDK_DIST).href
  );
  const { Contract, rpc, xdr } = StellarSdk;
  const deploy = JSON.parse(fs.readFileSync(path.join(ROOT, "deployments/testnet.json"), "utf8"));
  const server = new rpc.Server(deploy.rpcUrl);
  const c = deploy.contracts;
  const { requiredTargets, dataTargets, readLiveUntil } = await import(
    pathToFileURL(path.join(ROOT, "scripts/lib/ttl-targets.mjs")).href
  );
  const targets = requiredTargets(deploy);
  const instances = targets.filter((t) => t.kind === "instance");
  const proofTx = (key) => {
    const hash = deploy.proofs?.[key]?.txHash;
    assert(/^[0-9a-f]{64}$/.test(hash ?? ""), `deployments/testnet.json has no ${key} proof`);
    return hash;
  };
  /** Every listed proof transaction must be SUCCESS on Testnet. */
  const proofsSucceeded = async (...proofKeys) =>
    Promise.all(
      proofKeys.map(async (key) => {
        const hash = proofTx(key);
        const tx = await txStatus(server, hash);
        assert(tx.status === "SUCCESS", `${key} ${short(hash)} is ${tx.status}`);
        return `${key} ${short(hash)} SUCCESS @${tx.ledger} (${tx.via})`;
      })
    );

  await check("1. Soroban Testnet RPC on Protocol 30", async () => {
    const [network, latest] = await Promise.all([server.getNetwork(), server.getLatestLedger()]);
    assert(network.protocolVersion === 30, `protocolVersion is ${network.protocolVersion}`);
    assert(network.passphrase === deploy.networkPassphrase, "network passphrase mismatch");
    return `protocolVersion 30, ledger ${latest.sequence}`;
  });

  let ttlRows = [];
  await check(`2. ${instances.length} deployed contract instances exist`, async () => {
    const { latest, ttl } = await readLiveUntil(server, targets);
    ttlRows = targets.map((t, n) => ({ name: t.name, kind: t.kind, remaining: ttl[n] === null ? null : ttl[n] - latest }));
    const missing = ttlRows.filter((r) => r.remaining === null);
    assert(missing.length === 0, `missing: ${missing.map((r) => r.name).join(", ")}`);
    return `price guard, RedStone adapter, fleet manager, channel, x402 vault and ${c.fleetVaults.length} fleet vaults`;
  });

  await check("2b. Instance + WASM TTL >= 7 days", async () => {
    assert(ttlRows.length === targets.length, "TTL rows were not read");
    const low = ttlRows.filter((r) => (r.remaining ?? 0) < MIN_TTL_LEDGERS);
    assert(low.length === 0, `below horizon: ${low.map((r) => `${r.name} (${r.remaining})`).join(", ")}; run pnpm extend:ttl`);
    const min = Math.min(...ttlRows.map((r) => r.remaining));
    return `${ttlRows.length}/${targets.length} entries, min ${min.toLocaleString("en-US")} ledgers (~${Math.floor((min * 5) / 86_400)} days)`;
  });

  await check("2c. Persistent contract data TTL >= 7 days", async () => {
    const candidates = dataTargets(deploy);
    const { latest, ttl } = await readLiveUntil(server, candidates);
    const live = candidates.map((t, i) => ({ name: t.name, remaining: ttl[i] === null ? null : ttl[i] - latest })).filter((r) => r.remaining !== null);
    for (const critical of ["vaultAlpha AgentPolicy", "vaultAlpha CAP-71 agent AgentPolicy", "vaultAlpha AgentHot XLM", "vaultBeta AgentHot XLM", "vaultGamma AgentHot XLM", "x402Vault AgentHot XLM", `channel #${deploy.activeChannelId} state`]) {
      assert(live.some((r) => r.name === critical), `critical entry ${critical} not found on-chain`);
    }
    const registered = live.filter((r) => r.name.startsWith("fleetManager FleetVaultAt #")).length;
    assert(registered === c.fleetVaults.length, `${registered}/${c.fleetVaults.length} fleet registry entries found on-chain`);
    const low = live.filter((r) => r.remaining < MIN_TTL_LEDGERS);
    assert(low.length === 0, `below horizon: ${low.map((r) => `${r.name} (${r.remaining})`).join(", ")}; run pnpm extend:ttl`);
    const min = Math.min(...live.map((r) => r.remaining));
    return `${live.length} live data entries (vault buckets, policies, channel #${deploy.activeChannelId}, fleet registry), min ${min.toLocaleString("en-US")} ledgers (~${Math.floor((min * 5) / 86_400)} days)`;
  });

  await check("3. Reflector + RedStone agree on XLM and USDC via parsec-price-guard", async () => {
    const client = new ParsecRpcClient({ rpcUrl: deploy.rpcUrl, networkPassphrase: deploy.networkPassphrase, priceGuardId: c.priceGuardId });
    const [xlm, usdc] = await Promise.all([client.getGuardedPriceE7("XLM"), client.getGuardedPriceE7("USDC")]);
    const minSources = deploy.oracleQuorum.minQuorum;
    assert(xlm.sources_used >= minSources && usdc.sources_used >= minSources, `sources used: XLM ${xlm.sources_used}, USDC ${usdc.sources_used}, quorum ${minSources}`);
    const xlmUsd = Number(xlm.price_e7) / 1e7;
    const usdcUsd = Number(usdc.price_e7) / 1e7;
    assert(xlmUsd > 0, "XLM price is not positive");
    assert(Math.abs(usdcUsd - 1) <= USDC_DEPEG_TOLERANCE, `USDC depeg: $${usdcUsd}`);
    return `XLM $${xlmUsd.toFixed(4)}, USDC $${usdcUsd.toFixed(4)} (depeg-healthy, band $0.98 to $1.02), ${xlm.sources_used} independent sources, spread ${xlm.spread_bps} bps`;
  });

  await check("3b. Fleet: all vaults registered, ACTIVE, and lockdown CPU does not grow with the fleet", async () => {
    const client = new ParsecRpcClient({ rpcUrl: deploy.rpcUrl, networkPassphrase: deploy.networkPassphrase, fleetManagerId: c.fleetManagerId });
    const status = await client.getFleetStatus();
    assert(Number(status.fleet_size) === c.fleetVaults.length, `fleet manager reports ${status.fleet_size} vaults, recorded ${c.fleetVaults.length}`);
    assert(status.lockdown_active === false, "the fleet is in lockdown");
    const { vaults3, vaults25 } = deploy.fleetLockdownCpu;
    const growth = (vaults25 - vaults3) / vaults3;
    assert(Math.abs(growth) < 0.05, `lockdown CPU moved ${(growth * 100).toFixed(1)}% between 3 and 25 vaults`);
    await proofsSucceeded("activateFleetLockdown", "restoreFleetNormal");
    return `${status.fleet_size} vaults, 1 lockdown tx: ${vaults3.toLocaleString("en-US")} CPU at 3 vaults, ${vaults25.toLocaleString("en-US")} at 25 (${(growth * 100).toFixed(2)}%)`;
  });

  await check("4. Proof txs __check_auth + recovery pq_withdraw", async () => {
    const rows = await proofsSucceeded("customAccountCheckAuth", "pqWithdrawRecoveryCli");
    const rt = deploy.redteamVerification ?? {};
    for (const key of ["guardianTransferIntoReserve", "guardianApproveIntoReserve"]) {
      assert(String(rt[key] ?? "").includes("ContractError #16"), `${key} not recorded as ContractError #16`);
    }
    return `${rows.join(", ")}; guardian transfer and approve into the locked reserve #16`;
  });

  await check("4b. Proof #13: CAP-71 delegated XLM SAC.transfer (x402 smart-account shape)", async () => {
    const [row] = await proofsSucceeded("delegatedSacTransfer");
    const proof = deploy.proofs.delegatedSacTransfer;
    const hotDelta = BigInt(proof.agentHotBeforeStroops) - BigInt(proof.agentHotAfterStroops);
    assert(hotDelta === BigInt(proof.amountStroops), `AgentHot dropped ${hotDelta}, expected ${proof.amountStroops}`);
    assert(proof.delegate === deploy.agentPublicKey && proof.delegate !== deploy.sponsorPublicKey, "delegate is not the separate agent key");
    assert(proof.recipient === deploy.merchantPublicKey, "recipient is not the independent merchant");
    const rt = deploy.redteamVerification ?? {};
    for (const [key, code] of [
      ["delegatedApprove", "#7"],
      ["delegatedTransferUnlistedRecipient", "#10"],
      ["delegatedTransferBeyondAgentHot", "#15"],
      ["delegatedTransferUnregisteredToken", "#7"],
    ]) {
      assert(String(rt[key] ?? "").includes(`ContractError ${code}`), `${key} not recorded as ContractError ${code}`);
    }
    return `${row}, AgentHot -${hotDelta} stroops only; approve #7, unlisted #10, beyond AgentHot #15, unregistered token #7`;
  });

  await check("4d. Proof #14: x402 v2 payment from a Parsec vault", async () => {
    const [row] = await proofsSucceeded("x402AgentPayment");
    const proof = deploy.proofs.x402AgentPayment;
    assert(proof.payer === c.x402VaultId && proof.payTo === deploy.merchantPublicKey, "payer or payTo differs from the deployment");
    // The recorded hash must really be that transfer, not just any successful transaction.
    const effects = await fetch(`${HORIZON_URL}/transactions/${proof.txHash}/operations`, { signal: AbortSignal.timeout(15_000) });
    assert(effects.ok, `Horizon operations HTTP ${effects.status}`);
    const changes = (await effects.json())._embedded.records.flatMap((op) => op.asset_balance_changes ?? []);
    const moved = changes.find((x) => x.type === "transfer" && x.from === proof.payer && x.to === proof.payTo);
    assert(moved && BigInt(Math.round(Number(moved.amount) * 1e7)) === BigInt(proof.amountStroops), "the transaction does not move the recorded amount from the vault to the merchant");
    assert(proof.blocked.overCap.contractError.includes("#13") && proof.blocked.attackerPayTo.contractError.includes("#10"), "refusals are not recorded as #13 and #10");
    for (const { txHash } of [proof.blocked.overCap, proof.blocked.attackerPayTo]) {
      const tx = await fetch(`${HORIZON_URL}/transactions/${txHash}`, { signal: AbortSignal.timeout(15_000) });
      assert(tx.ok && (await tx.json()).successful === false, `refused payment ${txHash} is not a failed transaction (HTTP ${tx.status})`);
    }
    const elsewhere = proof.publicFacilitator;
    const settled = await txStatus(server, elsewhere.txHash);
    assert(settled.status === "SUCCESS", `the payment settled by ${elsewhere.url} is ${settled.status}`);
    assert(String(deploy.lockdownVerification.x402PaymentDuringLockdown).includes("#24"), "the fleet freeze is not recorded as #24 on the x402 vault");
    return `${row}, ${Number(proof.amountStroops) / 1e7} XLM vault to merchant; 20 XLM refused #13 and other payee refused #10, both as failed transactions; frozen fleet refuses #24; ${short(elsewhere.txHash)} settled by ${new URL(elsewhere.url).host}`;
  });

  await check("4e. Proof #15: eight paying agents stopped by one order", async () => {
    const [row] = await proofsSucceeded("fleetAgentsFreeze");
    const { agents, ledger } = deploy.proofs.fleetAgentsFreeze;
    // Read back from the ledger: every last payment succeeded no later than the order, and each payment that was on its way failed no earlier.
    // An agent between two payments has no such transaction: its next one was refused in the simulation.
    await Promise.all(
      agents.map(async (a) => {
        const [paid, refused] = await Promise.all([a.lastPaymentTx, a.failedTx].map(async (hash) => hash && (await fetch(`${HORIZON_URL}/transactions/${hash}`, { signal: AbortSignal.timeout(15_000) })).json()));
        assert(paid.successful === true && paid.source_account === a.agent && paid.ledger <= ledger, `last payment of ${short(a.agent)} is not before the order`);
        assert(a.refusal === "ContractError #100", `${short(a.agent)} was refused with ${a.refusal}`);
        assert(!refused || (refused.successful === false && refused.source_account === a.agent && refused.ledger >= ledger), `refusal of ${short(a.agent)} is not after the order`);
      })
    );
    return `${row}, ${agents.length} agents with accounts of their own, no payment after ledger ${ledger}, each refused with #100, ${agents.filter((a) => a.failedTx).length} of them by a failed transaction on the ledger`;
  });

  await check("4f. Proof #16: one signature stops Parsec wallets and an OpenZeppelin account", async () => {
    const [row] = await proofsSucceeded("killSwitch");
    const p = deploy.proofs.killSwitch;
    const onHorizon = async (hash) => {
      const res = await fetch(`${HORIZON_URL}/transactions/${hash}`, { signal: AbortSignal.timeout(15_000) });
      assert(res.ok, `Horizon ${short(hash)} HTTP ${res.status}`);
      return res.json();
    };
    const [before, refused, after] = await Promise.all([
      Promise.all(p.paidBefore.map(onHorizon)),
      Promise.all(p.refused.map((r) => onHorizon(r.txHash))),
      onHorizon(p.paidAfterResume),
    ]);
    assert(before.every((t) => t.successful && t.ledger <= p.ledger), "a payment before the order did not settle");
    assert(refused.every((t) => !t.successful && t.ledger >= p.ledger), "a payment after the order was not refused on the ledger");
    assert(after.successful, "the OpenZeppelin account did not pay again after pq_resume_all");
    // The account runs the recorded example Wasm of stellar-contracts, not code of this repository.
    const { entries } = await server.getLedgerEntries(new StellarSdk.Contract(p.openZeppelinAccount.contractId).getFootprint());
    const code = Buffer.from(entries[0].val.contractData.val.instance.executable.wasmHash.value).toString("hex");
    assert(code === p.openZeppelinAccount.source.sha256["multisig_account_example.wasm"], `the OpenZeppelin account runs ${short(code)}`);
    return `${row}, ${p.wallets.length} Parsec wallets and OpenZeppelin account ${short(p.openZeppelinAccount.contractId)} (stellar-contracts ${p.openZeppelinAccount.source.rev.slice(0, 7)}): 3 paid, 3 refused by failed transactions, 1 paid after the restart`;
  });

  await check("4g. Proof #17: purchases from two outside x402 sellers", async () => {
    const { payer, purchases } = deploy.proofs.outsideSellers;
    assert(payer === c.x402VaultId, "the payer is not the x402 vault");
    const rows = await Promise.all(
      purchases.map(async (b) => {
        const res = await fetch(`${HORIZON_URL}/transactions/${b.txHash}/operations`, { signal: AbortSignal.timeout(15_000) });
        assert(res.ok, `Horizon operations HTTP ${res.status}`);
        const changes = (await res.json())._embedded.records.flatMap((op) => op.asset_balance_changes ?? []);
        const moved = changes.find((x) => x.type === "transfer" && x.from === payer && x.to === b.payTo && x.asset_code === "USDC");
        assert(moved && Math.round(Number(moved.amount) * 1e7) === Number(b.amountStroops), `${b.seller}: ${short(b.txHash)} does not move the recorded amount`);
        return `${Number(b.amountStroops) / 1e7} USDC to ${b.seller} ${short(b.txHash)}`;
      })
    );
    return rows.join(", ");
  });

  await check("4c. P30 recording-mode bug controls (live re-run of Control A)", async () => {
    assert(fs.existsSync(P30_CONTROLS), "deployments/p30-bug-controls.json not found; run node scripts/prove-p30-bug-controls.mjs");
    const doc = JSON.parse(fs.readFileSync(P30_CONTROLS, "utf8"));
    assert(doc.isolated === true, "recorded controls did not isolate the failure");
    assert(doc.vaultAlpha.contractId === c.treasuryVaults[0], "controls ran against another Vault Alpha");
    assert(doc.vaultAlpha.executable.kind === "contractExecutableExternalRef", `Vault Alpha executable ${doc.vaultAlpha.executable.kind}`);
    assert(doc.controlVault.executable.kind === "contractExecutableWasm", `control vault executable ${doc.controlVault.executable.kind}`);
    // Live: the same recording-mode SAC.approve on the normal-Wasm control vault still succeeds.
    const { Account, Address, Operation, TransactionBuilder, nativeToScVal } = StellarSdk;
    const latest = (await server.getLatestLedger()).sequence;
    const sponsor = deploy.sponsorPublicKey;
    const acc = await server.getAccount(sponsor);
    const tx = new TransactionBuilder(new Account(sponsor, acc.sequenceNumber()), { fee: "100000", networkPassphrase: deploy.networkPassphrase })
      .addOperation(
        Operation.invokeContractFunction({
          contract: c.xlmSacId,
          function: "approve",
          args: [
            Address.fromString(doc.controlVault.contractId).toScVal(),
            Address.fromString(sponsor).toScVal(),
            nativeToScVal(100_000n, { type: "i128" }),
            nativeToScVal(latest + 1_000, { type: "u32" }),
          ],
        })
      )
      .setTimeout(60)
      .build();
    const sim = await server.simulateTransaction(tx);
    assert(!rpc.Api.isSimulationError(sim), `Control A recording-mode simulation now fails: ${String(sim.error).split("\n")[0]}`);
    return `baseline (ExternalRef Vault Alpha) FAILED try_borrow_mut; Control A (Wasm ${short(doc.controlVault.contractId)}) SUCCESS live @${sim.latestLedger}; Control B deposit_muxed + get_state SUCCESS (recorded @${doc.latestLedger})`;
  });
  await check("5. Offline recovery HTML: 0 external scripts, payload parity", async () => {
    assert(fs.existsSync(RECOVERY_HTML), "recovery/parsec-recovery.html not found; run pnpm build");
    const html = fs.readFileSync(RECOVERY_HTML, "utf8");
    const srcScripts = html.match(/<script[^>]*\bsrc\s*=/gi) ?? [];
    assert(srcScripts.length === 0, `${srcScripts.length} <script src=> tags`);
    const externalLinks = html.match(/<link[^>]+href\s*=\s*["']https?:/gi) ?? [];
    assert(externalLinks.length === 0, `${externalLinks.length} external <link> tags`);
    assert(!CDN_HOST_RE.test(html), `CDN URL found: ${html.match(CDN_HOST_RE)?.[0]}`);
    assert(html.includes("parsec/v1"), "ML-DSA context parsec/v1 not embedded");
    const { loadRecoveryPayloadModule } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/load-recovery-payload.mjs")).href);
    const recoveryMod = await loadRecoveryPayloadModule();
    const proof = deploy.proofs.pqWithdrawRecoveryCli;
    const offlineHex = recoveryMod.bytesToHex(recoveryMod.buildPqWithdrawPayloadHash(proof.withdrawParams));
    const sdkHex = bytesToHex(buildPqWithdrawPayloadHash(proof.withdrawParams));
    assert(offlineHex === proof.payloadHashHex, `offline signer hash ${offlineHex} != recorded ${proof.payloadHashHex}`);
    assert(sdkHex === offlineHex, "SDK and offline signer payload hashes differ");
    return `${Buffer.byteLength(html).toLocaleString("en-US")} bytes, 0 <script src>, 0 CDN, payload_hash ${short(offlineHex)} matches tx ${short(proof.txHash)}`;
  });

  await check("5b. deployments/live-runs.json: >= 15 valid SHA-256 heartbeat runs", async () => {
    assert(fs.existsSync(LIVE_RUNS), "deployments/live-runs.json not found; run pnpm heartbeat");
    const file = JSON.parse(fs.readFileSync(LIVE_RUNS, "utf8"));
    const runs = Array.isArray(file.runs) ? file.runs : [];
    assert(file.schema === "parsec-live-runs/v1", `schema ${file.schema}`);
    assert(runs.length >= MIN_RECORDED_RUNS, `${runs.length} runs, expected >= ${MIN_RECORDED_RUNS}`);
    assert(file.runCount === runs.length, `runCount ${file.runCount} != ${runs.length}`);
    const bad = runs.filter((r) => !verifyLiveGuardRun(r).valid || !r.verified || r.protocolVersion !== 30 || r.submitted !== false || r.xlmSpent !== "0");
    assert(bad.length === 0, `${bad.length} run(s) fail SHA-256 re-verification (first: #${bad[0]?.run})`);
    const ledgers = runs.map((r) => r.latestLedger);
    const blocks = runs.filter((r) => r.simulations.block20Xlm.errorCode === "ContractError #13").length;
    return `${runs.length}/${runs.length} fingerprints re-derived, every check PASS, ledgers ${Math.min(...ledgers)} to ${Math.max(...ledgers)}, ${blocks} x #13 blocks`;
  });

  let api = null;
  await check("6a. Temporary API starts (ephemeral port)", async () => {
    api = await startTemporaryApi();
    const res = await fetch(`${api.url}/api/health`);
    assert(res.status === 200, `/api/health returned ${res.status}`);
    return api.url;
  });

  if (api) {
    const base = api.url;
    await check("6b. GET /llms.txt", async () => {
      const res = await fetch(`${base}/llms.txt`);
      const text = await res.text();
      assert(res.status === 200, `HTTP ${res.status}`);
      assert(res.headers.get("content-type")?.startsWith("text/plain"), `content-type ${res.headers.get("content-type")}`);
      for (const id of [c.priceGuardId, c.redstoneAdapterId, c.fleetManagerId, c.channelId, c.x402VaultId, ...c.treasuryVaults]) {
        assert(text.includes(id), `missing contract ${id}`);
      }
      assert(!/[\u2013\u2014]/.test(text), "contains an em or en dash");
      return `${text.length.toLocaleString("en-US")} chars, every contract ID`;
    });

    await check("6c. GET /skill.md", async () => {
      const res = await fetch(`${base}/skill.md`);
      const text = await res.text();
      assert(res.status === 200, `HTTP ${res.status}`);
      assert(res.headers.get("content-type")?.startsWith("text/markdown"), `content-type ${res.headers.get("content-type")}`);
      assert(text.includes("@parsec/mcp") && text.includes("/api/demo/simulate-spend"), "playbook sections missing");
      return `${text.length.toLocaleString("en-US")} chars`;
    });

    await check("6d. GET /.well-known/parsec.json", async () => {
      const res = await fetch(`${base}/.well-known/parsec.json`);
      const doc = await res.json();
      assert(res.status === 200, `HTTP ${res.status}`);
      assert(doc.protocolVersion === 30, `protocolVersion ${doc.protocolVersion}`);
      assert(doc.contracts.priceGuard === c.priceGuardId && doc.contracts.channel === c.channelId, "contract IDs differ");
      assert(doc.contracts.vaults.length === 3, "expected 3 vaults");
      assert(doc.mcp.tools.length >= 9, `only ${doc.mcp.tools.length} MCP tools`);
      return `${doc.mcp.tools.length} MCP tools, ${doc.endpoints.length} endpoints, rate ${doc.mpp.rateStroopsPerToken} stroops/token`;
    });

    await check("6e. GET /api/audit-log.csv", async () => {
      const res = await fetch(`${base}/api/audit-log.csv`);
      const text = await res.text();
      assert(res.status === 200, `HTTP ${res.status}`);
      assert(res.headers.get("content-type")?.startsWith("text/csv"), `content-type ${res.headers.get("content-type")}`);
      const lines = text.trim().split(/\r\n/);
      assert(lines[0] === "source,timestamp,kind,label,function,contract,txHash,ledger,cpuInstructions,detail,explorerUrl", "unexpected header");
      const proofRows = lines.filter((l) => l.startsWith("deployment-proof,"));
      const proofCount = Object.keys(deploy.proofs ?? {}).length;
      assert(proofRows.length === proofCount, `expected ${proofCount} proof rows, got ${proofRows.length}`);
      const eventRows = lines.filter((l) => l.startsWith("rpc-event,")).length;
      return `${lines.length - 1} rows (${proofCount} proofs, ${eventRows} recent RPC events)`;
    });

    await check("6f. POST /api/demo/verify-p30-auth", async () => {
      const res = await fetch(`${base}/api/demo/verify-p30-auth`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = await res.json();
      assert(res.status === 200, `HTTP ${res.status}: ${body.error}`);
      assert(body.submitted === false && body.xlmSpent === "0", "verification must not submit");
      assert(body.txStatus === "SUCCESS", `txStatus ${body.txStatus}`);
      assert(body.guardianCommitmentMatches === true, "guardian commitment mismatch");
      // The public RPC may gain the upstream host fix (rs-soroban-env #1783) at any time: both results are valid.
      assert(body.recordingModeBugConfirmed === true || body.recordingModeError === null, `unexpected recording-mode error: ${body.recordingModeError}`);
      const recording = body.recordingModeBugConfirmed ? "recording mode still has the host error fixed in rs-soroban-env #1783" : "recording mode works (host fix live)";
      // SKIPPED (offline vault guardian, the hosted and CI default) is not a failure.
      assert(body.liveRpcVerified === true, `liveRpcVerified false (tx ${body.txStatus}, guardian ${body.guardianCommitmentMatches}, enforcing ${body.liveEnforcingSimulation})`);
      if (body.liveEnforcingSimulation === "SKIPPED") {
        assert(/PARSEC_VAULT_GUARDIAN_SEED_HEX is not configured/.test(String(body.liveEnforcingError ?? "")), "SKIPPED without the offline-guardian reason");
        return `VERIFIED: tx SUCCESS, guardian MATCH, ${recording}, ${body.elapsedMs} ms (enforcing sim SKIPPED: offline vault guardian)`;
      }
      assert(body.liveEnforcingSimulation === "SUCCESS", `enforcing ${body.liveEnforcingSimulation}`);
      return `VERIFIED in ${body.elapsedMs} ms, enforcing ${body.liveEnforcingCpuInstructions.toLocaleString("en-US")} CPU, ${recording}`;
    });

    await check("6g. POST /mcp remote MCP (initialize, tools/list, tools/call)", async () => {
      const call = async (id, method, params) => {
        const res = await fetch(`${base}/mcp`, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
        });
        assert(res.status === 200, `${method} returned HTTP ${res.status}`);
        return res.json();
      };
      const init = await call(1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "verify-all", version: "1" } });
      assert(init.result?.capabilities?.tools, "initialize has no tools capability");
      const list = await call(2, "tools/list");
      assert(list.result.tools.length === 10, `tools/list returned ${list.result.tools.length} tools`);
      assert(
        list.result.tools.some((t) => t.name === "parsec_execute_agent_spend" && t.annotations?.readOnlyHint === false),
        "parsec_execute_agent_spend missing or not marked as mutating"
      );
      const decoded = await call(3, "tools/call", { name: "parsec_decode_muxed_address", arguments: { wAddress: deploy.sampleMuxedAddress } });
      assert(decoded.result?.structuredContent?.vaultName === "Vault Alpha", "decode did not resolve Vault Alpha");
      const bad = await call(4, "tools/call", { name: "parsec_simulate_spend", arguments: { amountXlm: 0 } });
      assert(bad.error?.code === -32602, "invalid arguments did not return -32602");
      // Read-only: an over-cap spend is blocked on-chain and never submitted.
      const blocked = await call(5, "tools/call", { name: "parsec_execute_agent_spend", arguments: { amountXlm: 20 } });
      const spend = blocked.result?.structuredContent;
      assert(spend?.executed === false && spend?.errorCode === "ContractError #13", `20 XLM agent spend not blocked with #13: ${JSON.stringify(spend)}`);
      return `protocol ${init.result.protocolVersion}, 10 tools, decode #${decoded.result.structuredContent.muxedId} -> Vault Alpha, bad args -> -32602, execute 20 XLM -> #13 (not submitted)`;
    });

    await check("6h. Signed webhook: emit, list, verify, tamper", async () => {
      const json = { "content-type": "application/json" };
      const emitted = await (await fetch(`${base}/api/webhooks/test`, { method: "POST", headers: json, body: "{}" })).json();
      const ev = emitted.event;
      assert(/^sha256=[0-9a-f]{64}$/.test(ev?.signatureHeader ?? ""), "missing sha256 signature header");
      const list = await (await fetch(`${base}/api/webhooks/events`)).json();
      assert(list.events.some((e) => e.id === ev.id), "event not listed");
      const verify = async (payloadJson) =>
        (await fetch(`${base}/api/webhooks/verify`, { method: "POST", headers: json, body: JSON.stringify({ payloadJson, signatureHeader: ev.signatureHeader }) })).json();
      assert((await verify(ev.payloadJson)).valid === true, "valid signature rejected");
      assert((await verify(ev.payloadJson.replace('"amountXlm":20', '"amountXlm":21'))).valid === false, "tampered payload accepted");
      return `${ev.eventType} ${short(ev.signatureHeader, 15, 6)} VALID, tampered INVALID, key ${list.verification.keyFingerprint.slice(0, 15)}...`;
    });

    await check("6i. GET /api/stats (SHA-256 sealed) + POST /api/stats/check", async () => {
      const stats = await (await fetch(`${base}/api/stats`)).json();
      assert(stats.protocolVersion === 30 && stats.latestLedger > 0, `ledger ${stats.latestLedger}`);
      const expectedProofs = Object.keys(deploy.proofs ?? {}).length;
      assert(expectedProofs >= 14, `deployments/testnet.json records only ${expectedProofs} proofs`);
      assert(stats.contracts.deployed === instances.length && stats.proofs.count === expectedProofs, `${stats.contracts.deployed} contracts, ${stats.proofs.count}/${expectedProofs} proofs`);
      assert(stats.heartbeat.recordedRuns >= MIN_RECORDED_RUNS, `${stats.heartbeat.recordedRuns} recorded runs`);
      assert(stats.heartbeat.recordedValidFingerprints === stats.heartbeat.recordedRuns, "a recorded run fails API re-verification");
      assert(stats.liveErrors.length === 0, `live errors: ${stats.liveErrors.join("; ")}`);
      assert(statsPayloadHash(stats) === stats.sha256, "stats sha256 does not re-derive");
      const res = await fetch(`${base}/api/stats/check`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = await res.json();
      assert(res.status === 201, `check HTTP ${res.status}: ${body.error}`);
      assert(body.run.verified === true && verifyLiveGuardRun(body.run).valid, `live check ${body.run.passed}/${body.run.total}`);
      return `ledger ${stats.latestLedger}, ${stats.heartbeat.recordedRuns} recorded runs, TTL ${stats.ttl.status}, sha256 re-derived; live check ${body.run.passed}/${body.run.total} PASS`;
    });

    await check("6j. GET /?view=stats (Live Stats view)", async () => {
      const res = await fetch(`${base}/?view=stats`);
      const html = await res.text();
      assert(res.status === 200 && html.includes('id="root"'), `HTTP ${res.status}`);
      const js = fs
        .readdirSync(WEB_ASSETS)
        .filter((f) => f.endsWith(".js"))
        .map((f) => fs.readFileSync(path.join(WEB_ASSETS, f), "utf8"))
        .join("\n");
      for (const needle of ["Verify SHA-256 Integrity", "SHA-256 VERIFIED", "Run Live Guard Check Now", "/api/stats"]) {
        assert(js.includes(needle), `web bundle is missing "${needle}"`);
      }
      return "SPA route 200, bundle has the stats view and SHA-256 verifier";
    });

    await api.close();
  }

  const nameWidth = Math.max(...results.map((r) => r.name.length));
  const line = "-".repeat(nameWidth + 70);
  console.log(`\nParsec verifier (Stellar Testnet, read-only, 0 XLM spent)\n${line}`);
  for (const r of results) {
    console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name.padEnd(nameWidth)}  ${String(r.ms).padStart(5)} ms  ${r.detail}`);
  }
  const passed = results.filter((r) => r.ok).length;
  console.log(`${line}\n${passed}/${results.length} checks passed${passed === results.length ? " (100% PASS)" : ""}`);
  process.exit(passed === results.length ? 0 : 1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.stack : err);
  process.exit(1);
});

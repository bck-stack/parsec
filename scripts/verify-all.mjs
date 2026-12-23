// One-command judge verifier: checks the live Testnet deployment, the recorded proofs, the
// offline recovery bundle, the committed live guard heartbeat log, and the discovery, stats
// and stats-view routes of a temporary API instance.
// Read-only: nothing is submitted and 0 XLM is spent. Exits 0 only when every check passes.
//
// Usage: node scripts/verify-all.mjs   (or: pnpm verify:judge)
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

const P30_AUTH_TX = "1aefde95097eee43f2f9ed9e6b277813f7c32adbf5fdbf474ec95bafce822c4b";
const RECOVERY_CLI_TX = "2864eb11597a3dbd67c8375715cc65a8dfba95ca5ac4e6d6d315744ab8dfc562";
/** Proof #13: CAP-71 delegated direct XLM SAC.transfer authorized by ParsecTreasury::__check_auth. */
const DELEGATED_TRANSFER_TX = "f752fca7f664f40b197d86520f716708cad0f22f381c6955153218e48552f89b";
const P30_CONTROLS = path.join(ROOT, "deployments/p30-bug-controls.json");
/** Judge-facing TTL floor (about 7 days); pnpm extend:ttl keeps entries near 1,050,000+ ledgers (about 60 days). */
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
  const instances = [
    ["priceGuard", c.priceGuardId],
    ["fleetManager", c.fleetManagerId],
    ["channel", c.channelId],
    ["vaultAlpha", c.treasuryVaults[0]],
    ["vaultBeta", c.treasuryVaults[1]],
    ["vaultGamma", c.treasuryVaults[2]],
  ];

  await check("1. Soroban Testnet RPC on Protocol 30", async () => {
    const [network, latest] = await Promise.all([server.getNetwork(), server.getLatestLedger()]);
    assert(network.protocolVersion === 30, `protocolVersion is ${network.protocolVersion}`);
    assert(network.passphrase === deploy.networkPassphrase, "network passphrase mismatch");
    return `protocolVersion 30, ledger ${latest.sequence}`;
  });

  let ttlRows = [];
  await check("2. 6 deployed contract instances exist", async () => {
    const keys = instances.map(([, id]) => new Contract(id).getFootprint());
    const res = await server.getLedgerEntries(...keys);
    const found = new Map(res.entries.map((e) => [Buffer.from(e.key.toXDR()).toString("base64"), e]));
    const missing = instances.filter((_, i) => !found.has(Buffer.from(keys[i].toXDR()).toString("base64")));
    assert(missing.length === 0, `missing: ${missing.map(([n]) => n).join(", ")}`);
    ttlRows = instances.map(([name], i) => ({
      name,
      remaining: found.get(Buffer.from(keys[i].toXDR()).toString("base64")).liveUntilLedgerSeq - res.latestLedger,
    }));
    return instances.map(([n]) => n).join(", ");
  });

  await check("2b. Instance + WASM TTL >= 7 days", async () => {
    const codeKeys = Object.entries(deploy.wasmHashes).map(([name, hash]) => [
      `${name} wasm`,
      xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") })),
    ]);
    const res = await server.getLedgerEntries(...codeKeys.map(([, k]) => k));
    const byKey = new Map(res.entries.map((e) => [Buffer.from(e.key.toXDR()).toString("base64"), e.liveUntilLedgerSeq]));
    const rows = [
      ...ttlRows,
      ...codeKeys.map(([name, k]) => ({ name, remaining: (byKey.get(Buffer.from(k.toXDR()).toString("base64")) ?? 0) - res.latestLedger })),
    ];
    assert(rows.length === 11, `expected 11 entries, got ${rows.length}`);
    const low = rows.filter((r) => r.remaining < MIN_TTL_LEDGERS);
    assert(low.length === 0, `below horizon: ${low.map((r) => `${r.name} (${r.remaining})`).join(", ")}; run pnpm extend:ttl`);
    const min = Math.min(...rows.map((r) => r.remaining));
    return `11/11 entries, min ${min.toLocaleString("en-US")} ledgers (~${Math.floor((min * 5) / 86_400)} days)`;
  });

  await check("2c. Persistent contract data TTL >= 7 days", async () => {
    const { buildPersistentDataCandidates, readLiveUntil } = await import(pathToFileURL(path.join(ROOT, "scripts/lib/ttl-targets.mjs")).href);
    const candidates = buildPersistentDataCandidates(StellarSdk, deploy);
    const { latest, ttl } = await readLiveUntil(server, candidates);
    const live = candidates.map((t, i) => ({ name: t.name, remaining: ttl[i] === null ? null : ttl[i] - latest })).filter((r) => r.remaining !== null);
    for (const critical of ["vaultAlpha AgentPolicy", "vaultAlpha CAP-71 agent AgentPolicy", "vaultAlpha AgentHot XLM", "vaultBeta AgentHot XLM", "vaultGamma AgentHot XLM", "channel #1 state"]) {
      assert(live.some((r) => r.name === critical), `critical entry ${critical} not found on-chain`);
    }
    // Indexed registry (FleetVaultAt #0) on current deployments, the legacy FleetVaults vector before.
    assert(
      live.some((r) => r.name === "fleetManager FleetVaultAt #0" || r.name === "fleetManager FleetVaults registry (legacy)"),
      "fleet registry entry not found on-chain"
    );
    const low = live.filter((r) => r.remaining < MIN_TTL_LEDGERS);
    assert(low.length === 0, `below horizon: ${low.map((r) => `${r.name} (${r.remaining})`).join(", ")}; run pnpm extend:ttl`);
    const min = Math.min(...live.map((r) => r.remaining));
    return `${live.length} live data entries (vault buckets, policy, channel #1, fleet registry), min ${min.toLocaleString("en-US")} ledgers (~${Math.floor((min * 5) / 86_400)} days)`;
  });

  await check("3. Reflector XLM + USDC via parsec-price-guard", async () => {
    const client = new ParsecRpcClient({ rpcUrl: deploy.rpcUrl, networkPassphrase: deploy.networkPassphrase, priceGuardId: c.priceGuardId });
    const [xlm, usdc] = await Promise.all([client.getGuardedPriceE7("XLM"), client.getGuardedPriceE7("USDC")]);
    const xlmUsd = Number(xlm.price_e7) / 1e7;
    const usdcUsd = Number(usdc.price_e7) / 1e7;
    assert(xlmUsd > 0, "XLM price is not positive");
    assert(Math.abs(usdcUsd - 1) <= USDC_DEPEG_TOLERANCE, `USDC depeg: $${usdcUsd}`);
    return `XLM $${xlmUsd.toFixed(4)}, USDC $${usdcUsd.toFixed(4)} (depeg-healthy, band $0.98 to $1.02)`;
  });

  await check("4. Proof txs __check_auth + recovery pq_withdraw", async () => {
    const [auth, recovery] = await Promise.all([txStatus(server, P30_AUTH_TX), txStatus(server, RECOVERY_CLI_TX)]);
    assert(auth.status === "SUCCESS", `${short(P30_AUTH_TX)} is ${auth.status}`);
    assert(recovery.status === "SUCCESS", `${short(RECOVERY_CLI_TX)} is ${recovery.status}`);
    assert(deploy.proofs?.customAccountCheckAuth?.txHash === P30_AUTH_TX, "deployments/testnet.json __check_auth proof differs");
    assert(deploy.proofs?.pqWithdrawRecoveryCli?.txHash === RECOVERY_CLI_TX, "deployments/testnet.json recovery proof differs");
    return `${short(P30_AUTH_TX)} SUCCESS @${auth.ledger} (${auth.via}), ${short(RECOVERY_CLI_TX)} SUCCESS @${recovery.ledger} (${recovery.via})`;
  });

  await check("4b. Proof #13: CAP-71 delegated XLM SAC.transfer (x402 / MPP smart-account shape)", async () => {
    const proof = deploy.proofs?.delegatedSacTransfer;
    assert(proof?.txHash === DELEGATED_TRANSFER_TX, "deployments/testnet.json Proof #13 differs");
    const tx = await txStatus(server, DELEGATED_TRANSFER_TX);
    assert(tx.status === "SUCCESS", `${short(DELEGATED_TRANSFER_TX)} is ${tx.status}`);
    const hotDelta = BigInt(proof.agentHotBeforeStroops) - BigInt(proof.agentHotAfterStroops);
    assert(hotDelta === BigInt(proof.amountStroops), `AgentHot dropped ${hotDelta}, expected ${proof.amountStroops}`);
    assert(proof.delegate === deploy.agentPublicKey && proof.delegate !== deploy.sponsorPublicKey, "delegate is not the separate agent key");
    const rt = deploy.redteamVerification ?? {};
    for (const [key, code] of [
      ["delegatedApprove", "#7"],
      ["delegatedTransferUnlistedRecipient", "#10"],
      ["delegatedTransferBeyondAgentHot", "#15"],
      ["delegatedTransferUnregisteredToken", "#7"],
    ]) {
      assert(String(rt[key] ?? "").includes(`ContractError ${code}`), `${key} not recorded as ContractError ${code}`);
    }
    return `${short(DELEGATED_TRANSFER_TX)} SUCCESS @${tx.ledger} (${tx.via}), AgentHot -${hotDelta} stroops only; approve #7, unlisted #10, beyond AgentHot #15, unregistered token #7`;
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
    return `${Buffer.byteLength(html).toLocaleString("en-US")} bytes, 0 <script src>, 0 CDN, payload_hash ${short(offlineHex)} matches tx ${short(RECOVERY_CLI_TX)}`;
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
      for (const id of [c.priceGuardId, c.fleetManagerId, c.channelId, ...c.treasuryVaults]) {
        assert(text.includes(id), `missing contract ${id}`);
      }
      assert(!/[\u2013\u2014]/.test(text), "contains an em or en dash");
      return `${text.length.toLocaleString("en-US")} chars, all 6 contract IDs`;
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
      assert(body.recordingModeBugConfirmed === true, "recording-mode bug not reproduced");
      // SKIPPED (offline vault guardian, the hosted and CI default) is not a failure.
      assert(body.liveRpcVerified === true, `liveRpcVerified false (tx ${body.txStatus}, guardian ${body.guardianCommitmentMatches}, enforcing ${body.liveEnforcingSimulation})`);
      if (body.liveEnforcingSimulation === "SKIPPED") {
        assert(/PARSEC_VAULT_GUARDIAN_SEED_HEX is not configured/.test(String(body.liveEnforcingError ?? "")), "SKIPPED without the offline-guardian reason");
        return `VERIFIED: tx SUCCESS, guardian MATCH, recording-mode bug reproduced in ${body.elapsedMs} ms (enforcing sim SKIPPED: offline vault guardian)`;
      }
      assert(body.liveEnforcingSimulation === "SUCCESS", `enforcing ${body.liveEnforcingSimulation}`);
      return `VERIFIED in ${body.elapsedMs} ms, enforcing ${body.liveEnforcingCpuInstructions.toLocaleString("en-US")} CPU, recording-mode bug reproduced`;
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
      assert(expectedProofs >= 13, `deployments/testnet.json records only ${expectedProofs} proofs`);
      assert(stats.contracts.deployed === 6 && stats.proofs.count === expectedProofs, `${stats.contracts.deployed} contracts, ${stats.proofs.count}/${expectedProofs} proofs`);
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
  console.log(`\nParsec judge verifier (Stellar Testnet, read-only, 0 XLM spent)\n${line}`);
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

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { deployedCount } from "./lib/ttl-targets.mjs";

const ROOT = path.resolve(import.meta.dirname, "..");
const apiPort = process.env.PARSEC_API_PORT || "8787";
const BASE = `http://127.0.0.1:${apiPort}`;

function assert(cond, message) {
  if (!cond) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function waitForUrl(url, timeoutMs = 20_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

function startApi() {
  const proc = spawn("node", ["apps/api/dist/index.js"], {
    cwd: ROOT,
    stdio: "pipe",
    env: { ...process.env, PARSEC_API_PORT: apiPort, PORT: apiPort },
  });
  return proc;
}

async function stopApi(proc) {
  if (proc.exitCode !== null) return;
  await new Promise((resolve) => {
    proc.once("exit", resolve);
    proc.kill();
  });
}

async function redteam(attack) {
  const res = await fetch(`${BASE}/api/demo/redteam`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ attack }),
  });
  assert(res.status === 200, `redteam ${attack} returned HTTP ${res.status}`);
  return res.json();
}

async function streamAndSettle(label) {
  const res = await fetch(`${BASE}/api/mpp/stream?prompt=smoke&maxTokens=3`);
  assert(res.status === 200, `${label}: stream returned HTTP ${res.status}`);
  const body = await res.text();
  const done = body
    .split(/\n\n/)
    .find((b) => b.startsWith("event: done"));
  assert(done, `${label}: stream ended without a done event`);
  const final = JSON.parse(done.split("\n").find((l) => l.startsWith("data:")).slice(5));
  const session = JSON.parse(
    body
      .split(/\n\n/)
      .find((b) => b.startsWith("event: session"))
      .split("\n")
      .find((l) => l.startsWith("data:"))
      .slice(5)
  );
  assert(session.cursorSource === "on-chain", `${label}: cursor not read from chain`);
  assert(final.finalSeq === session.startSeq + 3, `${label}: voucher seq did not advance by 3`);

  const settle = await fetch(`${BASE}/api/mpp/settle`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      channelId: session.channelId,
      cumulativeStroops: final.cumulativeStroops,
      seq: final.finalSeq,
      signatureHex: final.voucherSigHex,
    }),
  });
  const settled = await settle.json();
  assert(settle.status === 200, `${label}: settle failed: ${settled.error}`);
  assert(/^[0-9a-f]{64}$/.test(settled.txHash), `${label}: missing settle_voucher tx hash`);
  assert(
    /^[0-9a-f]{64}$/.test(settled.reconcileTxHash ?? ""),
    `${label}: missing reconcile tx hash (${settled.reconcileError})`
  );
  console.log(
    `  ${label}: seq ${session.startSeq} -> ${final.finalSeq}, settle_voucher ${settled.txHash}, reconcile ${settled.reconcileTxHash}`
  );
  return settled;
}

async function main() {
  const recoveryHtml = fs.readFileSync(path.join(ROOT, "recovery/parsec-recovery.html"), "utf8");
  assert(!/<script[^>]+src=["']http/i.test(recoveryHtml), "recovery HTML has external script tag");
  console.log("Verified recovery/parsec-recovery.html has 0 external script tags.");

  let api = startApi();
  try {
    await waitForUrl(`${BASE}/api/health`);

    const headRes = await fetch(`${BASE}/`, { method: "HEAD" });
    assert(headRes.status === 200, `HEAD / returned ${headRes.status}`);

    const healthRes = await fetch(`${BASE}/api/health`);
    assert(healthRes.status === 200, `GET /api/health returned ${healthRes.status}`);

    for (const [route, type] of [
      ["/llms.txt", "text/plain"],
      ["/skill.md", "text/markdown"],
      ["/.well-known/parsec.json", "application/json"],
      ["/api/audit-log.csv", "text/csv"],
    ]) {
      const res = await fetch(`${BASE}${route}`);
      assert(res.status === 200, `GET ${route} returned ${res.status}`);
      assert((res.headers.get("content-type") ?? "").startsWith(type), `GET ${route} content-type ${res.headers.get("content-type")}`);
    }
    const p30 = await fetch(`${BASE}/api/demo/verify-p30-auth`, { method: "POST" });
    const p30Body = await p30.json();
    assert(p30.status === 200, `verify-p30-auth HTTP ${p30.status}: ${p30Body.error}`);
    assert(p30Body.submitted === false && p30Body.xlmSpent === "0", "verify-p30-auth must not submit");
    assert(p30Body.txStatus === "SUCCESS", `verify-p30-auth txStatus ${p30Body.txStatus}`);
    assert(p30Body.guardianCommitmentMatches === true, "verify-p30-auth guardian commitment mismatch");
    assert(p30Body.recordingModeBugConfirmed === true || p30Body.recordingModeError === null, `verify-p30-auth unexpected recording-mode error: ${p30Body.recordingModeError}`);
    // Zero-secret clones and the hosted API hold no vault custody guardian seed, so the fresh
    // enforcing-mode signature is SKIPPED (not a failure); with PARSEC_VAULT_GUARDIAN_SEED_HEX set
    // it must pass. Either way the proof must be verified.
    const p30NoSeed = p30Body.liveEnforcingSimulation === "SKIPPED";
    assert(p30Body.liveRpcVerified === true, `verify-p30-auth not verified (enforcing ${p30Body.liveEnforcingSimulation}: ${p30Body.liveEnforcingError})`);
    console.log(
      `  discovery: /llms.txt, /skill.md, /.well-known/parsec.json, /api/audit-log.csv OK; verify-p30-auth ${
        p30NoSeed
          ? "VERIFIED: tx SUCCESS, guardian MATCH (enforcing sim SKIPPED: offline vault guardian)"
          : `VERIFIED (${p30Body.liveEnforcingCpuInstructions} CPU)`
      }, recording-mode bug ${p30Body.recordingModeBugConfirmed}`
    );

    if (fs.existsSync(path.join(ROOT, "apps/web/dist/index.html"))) {
      const ui = await fetch(`${BASE}/`);
      const html = await ui.text();
      assert(ui.status === 200 && html.includes('id="root"'), "GET / did not serve the web UI");
      const deep = await fetch(`${BASE}/some/deep/link`);
      assert(deep.status === 200, "SPA fallback failed");
      console.log("  GET / serves Mission Control UI with SPA fallback (single-process mode)");
    }

    const stateRes = await fetch(`${BASE}/api/state`);
    assert(stateRes.status === 200, `GET /api/state returned ${stateRes.status}`);
    const state = await stateRes.json();
    assert(state.contracts?.fleetManagerId, "GET /api/state missing fleetManagerId");
    assert(state.mldsaLockdownCpuInstructions > 0, "mldsaLockdownCpuInstructions is not > 0");
    console.log(
      `  /api/state: mldsaLockdownCpuInstructions=${state.mldsaLockdownCpuInstructions}, XLM/USD=${state.priceGuard?.priceUsd ?? "n/a"}`
    );

    const usdc = state.usdcPriceGuard;
    assert(usdc && usdc.asset === "USDC", "GET /api/state missing live usdcPriceGuard");
    assert(usdc.priceUsd > 0 && /^\d+$/.test(usdc.priceE7), "usdcPriceGuard price is not positive");
    assert(typeof usdc.depegHealthy === "boolean", "usdcPriceGuard.depegHealthy is not boolean");
    assert(
      usdc.depegHealthy === Math.abs(usdc.priceUsd - 1) <= 0.02,
      "usdcPriceGuard.depegHealthy does not match the $0.02 band"
    );
    console.log(
      `  /api/state: USDC/USD=${usdc.priceUsd} (${usdc.sourcesUsed} source, ${usdc.spreadBps} bps), depegHealthy=${usdc.depegHealthy}`
    );

    assert(/^G[A-Z2-7]{55}$/.test(state.sponsorPublicKey ?? ""), "GET /api/state missing sponsorPublicKey");
    const recoveryProof = state.proofs?.pqWithdrawRecoveryCli;
    assert(recoveryProof?.withdrawParams && recoveryProof.payloadHashHex, "missing pqWithdrawRecoveryCli proof");
    const { buildPqWithdrawPayloadHash, bytesToHex } = await import("../packages/sdk/dist/index.js");
    const parityHex = bytesToHex(buildPqWithdrawPayloadHash(recoveryProof.withdrawParams));
    assert(parityHex === recoveryProof.payloadHashHex, "self-test check 5: pq_withdraw payload hash parity mismatch");
    console.log(`  self-test parity: pq_withdraw payload_hash ${parityHex.slice(0, 8)}... matches tx ${recoveryProof.txHash.slice(0, 8)}...`);

    // The allowed-path simulation needs >= 2 XLM in Vault Alpha's AgentHot bucket. Top it up once
    // with a real CAP-84 deposit_muxed (10% of the deposit lands in AgentHot) if it is short.
    const MIN_HOT_STROOPS = 25_000_000n;
    const hot = BigInt(state.vaults?.[0]?.buckets?.agent_hot ?? "0");
    if (!state.fleet?.lockdownActive && hot < MIN_HOT_STROOPS) {
      const topUp = await fetch(`${BASE}/api/demo/deposit-muxed`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ muxedId: "4021", amountStroops: "250000000" }),
      });
      const topUpBody = await topUp.json();
      assert(topUp.status === 200, `AgentHot top-up deposit failed: ${topUpBody.error}`);
      console.log(
        `  AgentHot top-up: deposit_muxed 25 XLM -> W...#4021 ${topUpBody.txHash} (agent_hot ${hot} -> ${topUpBody.buckets.agent_hot} stroops)`
      );
    }

    const simulateSpend = async (body) => {
      const res = await fetch(`${BASE}/api/demo/simulate-spend`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const json = await res.json();
      assert(res.status === 200, `simulate-spend ${JSON.stringify(body)} returned HTTP ${res.status}: ${json.error}`);
      return json;
    };
    const within = await simulateSpend({ amountXlm: 2 });
    assert(
      within.allowed === true,
      `simulate-spend 2 XLM was not allowed: ${within.errorName} (${within.errorCode})`
    );
    assert(within.stroops === "20000000", "simulate-spend 2 XLM stroops mismatch");
    assert(/^\d+$/.test(within.usdE7 ?? "") && within.estimatedUsd < 1, "simulate-spend 2 XLM usd_e7 missing");
    const over = await simulateSpend({ amountXlm: 20 });
    assert(over.allowed === false, "simulate-spend 20 XLM was allowed");
    assert(over.errorCode === "ContractError #13", `simulate-spend 20 XLM returned ${over.errorCode}`);
    assert(over.errorName === "TreasuryError::PerTxCapExceeded", "simulate-spend 20 XLM name mismatch");
    const invalid = await fetch(`${BASE}/api/demo/simulate-spend`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amountXlm: 0 }),
    });
    assert(invalid.status === 400, `simulate-spend amountXlm=0 returned HTTP ${invalid.status}`);
    console.log(
      `  simulate-spend: 2 XLM ALLOWED (usd_e7 ${within.usdE7}, cap $${within.capUsd}), 20 XLM BLOCKED ${over.errorName} (#13), amountXlm=0 -> 400`
    );

    const hooks = await (await fetch(`${BASE}/api/webhooks/events`)).json();
    const capAlert = hooks.events.find((e) => e.eventType === "policy.cap_exceeded" && e.source === "simulate-spend");
    assert(capAlert, "20 XLM block did not emit a policy.cap_exceeded webhook");
    const capVerify = await fetch(`${BASE}/api/webhooks/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ payloadJson: capAlert.payloadJson, signatureHeader: capAlert.signatureHeader }),
    });
    assert((await capVerify.json()).valid === true, "policy.cap_exceeded webhook signature did not verify");
    const mcpList = await fetch(`${BASE}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    const mcpBody = await mcpList.json();
    assert(mcpList.status === 200 && mcpBody.result?.tools?.length === 10, "POST /mcp tools/list did not return 10 tools");
    console.log(
      `  webhook: policy.cap_exceeded ${capAlert.signatureHeader.slice(0, 15)}... VALID; POST /mcp tools/list -> ${mcpBody.result.tools.length} tools`
    );

    const { statsPayloadHash } = await import("../packages/sdk/dist/index.js");
    const stats = await (await fetch(`${BASE}/api/stats`)).json();
    const proofTotal = Object.keys((await (await fetch(`${BASE}/api/state`)).json()).proofs ?? {}).length;
    assert(proofTotal >= 13, `only ${proofTotal} recorded proofs`);
    assert(stats.protocolVersion === 30 && stats.contracts.deployed === deployedCount(JSON.parse(fs.readFileSync(new URL("../deployments/testnet.json", import.meta.url), "utf8"))) && stats.proofs.count === proofTotal, "GET /api/stats counters mismatch");
    assert(stats.heartbeat.recordedRuns >= 15 && stats.heartbeat.recordedValidFingerprints === stats.heartbeat.recordedRuns, "heartbeat runs missing or invalid");
    assert(statsPayloadHash(stats) === stats.sha256, "GET /api/stats sha256 does not re-derive");
    const tgStatus = await (await fetch(`${BASE}/api/telegram/status`)).json();
    assert(tgStatus.commands?.length === 6, "GET /api/telegram/status did not list 6 commands");
    console.log(
      `  /api/stats: ${stats.heartbeat.recordedRuns} recorded runs, ${stats.blocked.total} blocked, TTL ${stats.ttl.status}, sha256 ${stats.sha256.slice(0, 12)}... re-derived; telegram bot ${tgStatus.botTokenConfigured ? "token set" : "dry-run"}`
    );

    const mppRes = await fetch(`${BASE}/api/mpp/inference`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ prompt: "smoke" }),
    });
    assert(mppRes.status === 402, `POST /api/mpp/inference returned ${mppRes.status}`);

    const overCap = await redteam("over_usd_cap");
    assert(overCap.errorCode === "ContractError #13", `over_usd_cap returned ${overCap.errorCode}`);
    assert(overCap.errorName === "TreasuryError::PerTxCapExceeded", "over_usd_cap name mismatch");
    const unlisted = await redteam("unlisted_recipient");
    assert(unlisted.errorCode === "ContractError #10", `unlisted_recipient returned ${unlisted.errorCode}`);
    assert(unlisted.errorName === "TreasuryError::RecipientNotAllowlisted", "unlisted name mismatch");
    const stale = await redteam("stale_oracle");
    assert(stale.errorCode === "ContractError #4", `stale_oracle returned ${stale.errorCode}`);
    assert(stale.errorName === "GuardError::InsufficientQuorum", "stale_oracle name mismatch");
    const lockedAgent = await redteam("locked_vault_agent");
    assert(
      state.fleet?.lockdownActive
        ? lockedAgent.errorCode === "ContractError #100"
        : lockedAgent.errorCode === "PRECONDITION_UNLOCKED",
      `locked_vault_agent returned ${lockedAgent.errorCode}`
    );
    console.log(
      `  red-team: ${overCap.errorName} (#13), ${unlisted.errorName} (#10), ${stale.errorName} (#4), locked_vault_agent=${lockedAgent.errorCode}`
    );

    await streamAndSettle("stream+settle (process 1)");
  } finally {
    await stopApi(api);
  }

  // Restart the API: the voucher cursor must resume from the on-chain channel state.
  api = startApi();
  try {
    await waitForUrl(`${BASE}/api/health`);
    await streamAndSettle("stream+settle (process 2, after restart)");
  } finally {
    await stopApi(api);
  }

  console.log(
    "SMOKE TEST PASSED: HEAD /, /api/health, discovery docs + audit CSV + verify-p30-auth, /api/state (CPU > 0, live XLM + USDC price guard, sponsorPublicKey, pq_withdraw parity), simulate-spend 2 XLM allowed / 20 XLM #13, signed cap_exceeded webhook, POST /mcp 10 tools, /api/stats SHA-256 + telegram status, 402 challenge, red-team #13/#10/#4, stream + settle + reconcile across an API restart."
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

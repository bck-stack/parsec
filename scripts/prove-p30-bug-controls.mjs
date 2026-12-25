// Protocol 30 recording-mode host bug: live Stellar Testnet control experiments.
//
// Recording-mode simulation of SAC.approve(Vault Alpha, ...) fails inside the host with
// `HostError: Error(Context, InternalError)` / `host.0.storage.try_borrow_mut failed`. Vault Alpha
// is a CAP-85 fleet vault (an `ExternalRef` executable that points at parsec-fleet-manager) and a
// CustomAccount that must authorize the call itself. These controls isolate which of those two
// properties triggers the failure:
//
//   Baseline:  SAC.approve(Vault Alpha, ...)     ExternalRef + vault authorizes itself  -> fails?
//   Control A: SAC.approve(normal vault, ...)    plain Wasm executable, same treasury WASM,
//                                                vault authorizes itself                -> succeeds?
//   Control B: VaultAlpha.deposit_muxed(sponsor) ExternalRef executes, but a G... account
//                                                authorizes (not the custom account)    -> succeeds?
//              VaultAlpha.get_state()            ExternalRef read-only call, no auth    -> succeeds?
//
// Control A deploys one small standalone parsec-treasury instance (normal Wasm executable, random
// unused guardian commitment, holds no funds). Every other step is a read-only simulation.
// Results (contract IDs, executables, ledgers, exact RPC responses) are written to
// deployments/p30-bug-controls.json. No secret is printed or written.
//
// Usage: node scripts/prove-p30-bug-controls.mjs [--reuse | --reuse=<C...> --deploy-tx=<hash>]
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  StellarSdk,
  buildPqKeyCommitmentScValStruct,
  bytesToHex,
  encodeSubAccountAddress,
  extractCpuInstructions,
} from "../packages/sdk/dist/index.js";
import { patientServer } from "./lib/patient-server.mjs";

const { Account, Address, Contract, Keypair, Operation, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } =
  StellarSdk;

const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const OUT_PATH = path.join(ROOT, "deployments/p30-bug-controls.json");
const BUG_MARKER = "try_borrow_mut";
const MAX_ERROR_CHARS = 2_000;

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

function cliSecret(alias = "parsec-dev") {
  const cargoBin = path.join(process.env.USERPROFILE || process.env.HOME || "", ".cargo", "bin");
  const env = { ...process.env, PATH: `${cargoBin}${path.delimiter}${process.env.PATH || ""}` };
  for (const k of Object.keys(env)) if (k.startsWith("STELLAR_")) delete env[k];
  return execFileSync("stellar", ["keys", "secret", alias], { cwd: os.tmpdir(), encoding: "utf8", env }).trim();
}

/** Executable kind of a contract instance as stored on-chain (Wasm hash, SAC or CAP-85 ref). */
async function readExecutable(server, contractId) {
  const res = await server.getLedgerEntries(new Contract(contractId).getFootprint());
  const entry = res.entries[0];
  if (!entry) return { kind: "missing" };
  const exec = entry.val.value.val.instance.executable;
  const out = { kind: exec.type, liveUntilLedgerSeq: entry.liveUntilLedgerSeq ?? null };
  if (exec.wasmHash) out.wasmHash = bytesToHex(new Uint8Array(exec.wasmHash.value));
  if (exec.externalRef) {
    const owner = exec.externalRef.executableOwner;
    out.executableOwner = owner?.contractId?.value
      ? StrKey.encodeContract(Buffer.from(owner.contractId.value))
      : String(owner);
    out.tag = String(exec.externalRef.tag);
  }
  return out;
}
/** Recording-mode simulation (no auth entries supplied), summarized with the exact RPC fields. */
async function recordingSim(server, sponsor, op, label) {
  const acc = await server.getAccount(sponsor);
  const tx = new TransactionBuilder(new Account(sponsor, acc.sequenceNumber()), {
    fee: "100000",
    networkPassphrase: StellarSdk.Networks.TESTNET,
  })
    .addOperation(op)
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  const base = { label, authMode: "recording", latestLedger: sim.latestLedger ?? null };
  if (rpc.Api.isSimulationError(sim)) {
    const error = String(sim.error);
    const eventText = (sim.events ?? [])
      .map((e) => {
        try {
          return Buffer.from(e.toXDR()).toString("latin1");
        } catch {
          return "";
        }
      })
      .join(" ");
    // The host's message is in the diagnostic events: keep its printable text around the marker.
    const at = eventText.indexOf(BUG_MARKER);
    const diagnosticExcerpt =
      at === -1 ? null : eventText.slice(Math.max(0, at - 120), at + 80).replace(/[^\x20-\x7e]+/g, " ").trim();
    return {
      ...base,
      outcome: "FAILED",
      reproducesTryBorrowMut: `${error} ${eventText}`.includes(BUG_MARKER),
      diagnosticExcerpt,
      errorFirstLine: error.split("\n")[0],
      error: error.slice(0, MAX_ERROR_CHARS),
      diagnosticEvents: (sim.events ?? []).length,
    };
  }
  const auth = sim.result?.auth ?? [];
  return {
    ...base,
    outcome: "SUCCESS",
    reproducesTryBorrowMut: false,
    minResourceFee: String(sim.minResourceFee ?? ""),
    cpuInstructions: extractCpuInstructions(sim),
    recordedAuthEntries: auth.length,
    recordedAuthAddresses: auth.map((a) => {
      const creds = typeof a.credentials === "function" ? a.credentials() : a.credentials;
      const inner = creds?.addressV2 ?? creds?.address ?? creds?.addressWithDelegates?.addressCredentials;
      const addr = inner?.address;
      if (addr?.contractId?.value) return StrKey.encodeContract(Buffer.from(addr.contractId.value));
      if (addr?.accountId) return String(addr.accountId);
      return creds?.type ?? "unknown";
    }),
    recordedAuthCredentialTypes: auth.map((a) => {
      const creds = typeof a.credentials === "function" ? a.credentials() : a.credentials;
      return creds?.type ?? "unknown";
    }),    returnValue: sim.result?.retval ? JSON.stringify(scValToNative(sim.result.retval), (_k, v) => (typeof v === "bigint" ? v.toString() : v)) : null,
  };
}

async function deployNormalVault(server, kp, deploy) {
  const splitScVal = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("cold_bps"), val: xdr.ScVal.scvU32(7000) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("hot_bps"), val: xdr.ScVal.scvU32(1000) }),
    new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("reserve_bps"), val: xdr.ScVal.scvU32(2000) }),
  ]);
  // Unused random guardian commitment: nobody holds its key, the control vault holds no funds.
  const guardian = buildPqKeyCommitmentScValStruct("ml-dsa-65", new Uint8Array(crypto.randomBytes(32)));
  const acc = await server.getAccount(kp.publicKey());
  const tx = new TransactionBuilder(acc, { fee: "1000000", networkPassphrase: StellarSdk.Networks.TESTNET })
    .addOperation(
      Operation.createCustomContract({
        address: Address.fromString(kp.publicKey()),
        wasmHash: Buffer.from(deploy.wasmHashes.treasury, "hex"),
        salt: crypto.randomBytes(32),
        constructorArgs: [
          guardian,
          Address.fromString(deploy.contracts.priceGuardId).toScVal(),
          splitScVal,
          nativeToScVal(0n, { type: "u64" }),
          xdr.ScVal.scvVoid(),
        ],
      })
    )
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`Control vault deploy simulation failed: ${String(sim.error).split("\n")[0]}`);
  const assembled = rpc.assembleTransaction(tx, sim).build();
  assembled.sign(kp);
  const sent = await server.sendTransaction(assembled);
  if (sent.status === "ERROR") throw new Error(`Control vault deploy rejected: ${JSON.stringify(sent.errorResult)}`);
  let res = await server.getTransaction(sent.hash);
  for (let i = 0; i < 30 && res.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1200));
    res = await server.getTransaction(sent.hash);
  }
  if (res.status !== "SUCCESS") throw new Error(`Control vault deploy ${sent.hash} ended with ${res.status}`);
  return { contractId: String(scValToNative(res.returnValue)), txHash: sent.hash, ledger: res.ledger };
}

async function main() {
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const localEnv = readEnvFile(path.join(ROOT, ".env"));
  const kp = Keypair.fromSecret(process.env.PARSEC_FEE_PAYER_SECRET || localEnv.PARSEC_FEE_PAYER_SECRET || cliSecret());
  const sponsor = kp.publicKey();
  const server = patientServer(deploy.rpcUrl);
  const network = await server.getNetwork();
  const vaultAlpha = deploy.contracts.treasuryVaults[0];
  const xlm = deploy.contracts.xlmSacId;

  const previous = fs.existsSync(OUT_PATH) ? JSON.parse(fs.readFileSync(OUT_PATH, "utf8")) : null;
  // --reuse keeps the control vault from the previous run; --reuse=<C...> names one explicitly.
  const reuseArg = process.argv.find((a) => a.startsWith("--reuse"));
  const reuseId = reuseArg?.includes("=") ? reuseArg.split("=")[1] : null;
  let control;
  if (reuseId) {
    const txArg = process.argv.find((a) => a.startsWith("--deploy-tx="));
    control = { contractId: reuseId, txHash: txArg ? txArg.split("=")[1] : (previous?.controlVault?.txHash ?? null) };
    console.log(`Reusing control vault ${control.contractId}`);
  } else if (reuseArg && previous?.controlVault?.contractId && previous.treasuryWasmHash === deploy.wasmHashes.treasury) {
    control = previous.controlVault;
    console.log(`Reusing control vault ${control.contractId}`);
  } else {
    control = await deployNormalVault(server, kp, deploy);
    console.log(`Deployed standalone control vault (normal Wasm executable): ${control.contractId} (tx ${control.txHash})`);
  }

  const latest = (await server.getLatestLedger()).sequence;
  const approve = (owner) =>
    Operation.invokeContractFunction({
      contract: xlm,
      function: "approve",
      args: [
        Address.fromString(owner).toScVal(),
        Address.fromString(sponsor).toScVal(),
        nativeToScVal(100_000n, { type: "i128" }),
        nativeToScVal(latest + 1_000, { type: "u32" }),
      ],
    });

  const [alphaExec, controlExec] = await Promise.all([readExecutable(server, vaultAlpha), readExecutable(server, control.contractId)]);
  const baseline = await recordingSim(server, sponsor, approve(vaultAlpha), "Baseline: XLM SAC.approve(Vault Alpha, sponsor) - ExternalRef vault authorizes itself");
  const controlA = await recordingSim(server, sponsor, approve(control.contractId), "Control A: XLM SAC.approve(normal Wasm vault, sponsor) - same treasury WASM, vault authorizes itself");
  const controlB = await recordingSim(
    server,
    sponsor,
    Operation.invokeContractFunction({
      contract: vaultAlpha,
      function: "deposit_muxed",
      args: [
        Address.fromString(sponsor).toScVal(),
        Address.fromString(encodeSubAccountAddress(vaultAlpha, 4021)).toScVal(),
        Address.fromString(xlm).toScVal(),
        nativeToScVal(10_000_000n, { type: "i128" }),
      ],
    }),
    "Control B: VaultAlpha.deposit_muxed(sponsor, W... #4021, 1 XLM) - ExternalRef vault executes, sponsor G... account authorizes"
  );
  const controlB2 = await recordingSim(
    server,
    sponsor,
    Operation.invokeContractFunction({ contract: vaultAlpha, function: "get_state", args: [] }),
    "Control B2: VaultAlpha.get_state() - ExternalRef vault, read-only, no authorization"
  );

  if (baseline.outcome === "SUCCESS") {
    console.log("Recording mode now works for the ExternalRef vault: this RPC runs the upstream host fix (rs-soroban-env #1783).");
    console.log(`Kept the recorded controls in ${path.relative(ROOT, OUT_PATH)}.`);
    return;
  }

  const isolated =
    baseline.outcome === "FAILED" &&
    baseline.reproducesTryBorrowMut &&
    controlA.outcome === "SUCCESS" &&
    controlB.outcome === "SUCCESS" &&
    controlB2.outcome === "SUCCESS";
  const conclusion = isolated
    ? "Root cause isolated: recording mode fails only when a CAP-85 ExternalRef contract must authorize as a CustomAccount (__check_auth path). The same treasury WASM deployed as a normal Wasm executable records the same SAC.approve auth fine (Control A), and the ExternalRef vault itself executes deposit_muxed and get_state in recording mode when a G... account (or nobody) authorizes (Control B). Workaround stays: build the SorobanAuthorizationEntry explicitly and simulate in enforcing mode."
    : "Controls did not isolate the failure as expected; see the raw results.";

  const doc = {
    schema: "parsec-p30-bug-controls/v1",
    network: deploy.network,
    networkPassphrase: deploy.networkPassphrase,
    protocolVersion: Number(network.protocolVersion),
    recordedAt: new Date().toISOString(),
    latestLedger: latest,
    submitted: "Control A deploy only; every simulation is read-only",
    treasuryWasmHash: deploy.wasmHashes.treasury,
    vaultAlpha: { contractId: vaultAlpha, executable: alphaExec },
    controlVault: { ...control, executable: controlExec, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${control.txHash}` },
    results: { baseline, controlA, controlB, controlB2 },
    isolated,
    conclusion,
  };
  fs.writeFileSync(OUT_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
  for (const r of [baseline, controlA, controlB, controlB2]) {
    console.log(`${r.outcome.padEnd(7)} ${r.label}${r.outcome === "FAILED" ? `\n        ${r.errorFirstLine}${r.reproducesTryBorrowMut ? " (try_borrow_mut)" : ""}` : ""}`);
  }
  console.log(`Vault Alpha executable: ${alphaExec.kind}; control vault executable: ${controlExec.kind}`);
  console.log(conclusion);
  console.log(`Saved ${path.relative(ROOT, OUT_PATH)}`);
  if (!isolated) process.exit(1);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});

// Builds the limits circuit and its keys.
//
//   node build.mjs            compiles the circuit and checks that the committed
//                             keys belong to it (needs `circom` 2.2.2 on the PATH)
//
// New keys, after which the contract has to be deployed again:
//
//   node build.mjs begin <name>                       build/1.zkey
//   node build.mjs contribute <in> <out> <name>       on any other machine
//   node build.mjs finish <last> <name> [<name>...]   the files of this repository
//
// Groth16 needs a setup in two parts. The first is the public "perpetual powers
// of tau" ceremony, whose result is downloaded and compared with its published
// checksum. The second belongs to this circuit: every contributor adds
// randomness and forgets it, and the keys are safe if one of them did. On top
// comes the hash of a Testnet ledger that closed after the last contribution
// was fixed. `setup.json` names the contributors. Both are mine: a computer and
// a fresh machine of GitHub Actions (`.github/workflows/zk-contribution.yml`).
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as snarkjs from "snarkjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "build");
const keys = join(here, "..", "packages", "sdk", "zk");
const PTAU = {
  url: "https://circom.info/powersOfTau28_hez_final_14.ptau",
  blake2b: "eeefbcf7c3803b523c94112023c7ff89558f9b8e0cf5d6cdcba3ade60f168af4a181c9c21774b94fbae6c90411995f7d854d02ebd93fb66043dbb06f17a831c1",
};
const RPC = "https://soroban-testnet.stellar.org";
const BEACON_ROUNDS = 10;
const files = {
  r1cs: join(out, "limits.r1cs"),
  ptau: join(out, "powers-of-tau-14.ptau"),
  zkey: join(keys, "limits.zkey"),
  wasm: join(keys, "limits.wasm"),
  vk: join(here, "verification-key.json"),
  record: join(here, "setup.json"),
  rust: join(here, "..", "contracts", "parsec-hidden-limits", "src", "key.rs"),
};
const digest = (algorithm, path) => createHash(algorithm).update(readFileSync(path)).digest("hex");
const quiet = { info() {}, debug() {}, warn: console.warn, error: console.error };

function compile() {
  mkdirSync(out, { recursive: true });
  const run = spawnSync("circom", ["limits.circom", "--r1cs", "--wasm", "--O2", "-l", "node_modules", "-o", "build"], { cwd: here, encoding: "utf8" });
  if (run.status !== 0) throw new Error(`circom failed: ${run.error?.message ?? run.stderr}`);
}

async function powersOfTau() {
  if (!existsSync(files.ptau)) {
    const res = await fetch(PTAU.url);
    if (!res.ok) throw new Error(`${PTAU.url} answered ${res.status}`);
    writeFileSync(files.ptau, Buffer.from(await res.arrayBuffer()));
  }
  if (digest("blake2b512", files.ptau) !== PTAU.blake2b) throw new Error("the powers of tau file does not have its published checksum");
}

async function rpc(method, params) {
  const res = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const body = await res.json();
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

/** The hash of a ledger that closes after this call. */
async function laterLedger() {
  const now = (await rpc("getLatestLedger")).sequence;
  for (;;) {
    await new Promise((r) => setTimeout(r, 3000));
    if ((await rpc("getLatestLedger")).sequence > now + 3) break;
  }
  const { ledgers } = await rpc("getLedgers", { startLedger: now + 2, pagination: { limit: 1 } });
  return { sequence: ledgers[0].sequence, hash: ledgers[0].hash };
}

const field = (v) => BigInt(v).toString(16).padStart(64, "0");
const g1 = (p) => field(p[0]) + field(p[1]);
const g2 = (p) => field(p[0][1]) + field(p[0][0]) + field(p[1][1]) + field(p[1][0]);

/** The verification key as Rust constants. */
export function rustKey(vk) {
  const line = (name, size, hex) => `pub const ${name}: [u8; ${size}] = hex(b"${hex}");\n`;
  return (
    "//! Verification key of `circuits/limits.circom`, written by `circuits/build.mjs`.\n\n" +
    "use crate::hex;\n\n" +
    line("ALPHA", 64, g1(vk.vk_alpha_1)) +
    line("BETA", 128, g2(vk.vk_beta_2)) +
    line("GAMMA", 128, g2(vk.vk_gamma_2)) +
    line("DELTA", 128, g2(vk.vk_delta_2)) +
    `/// One point per public input, after the constant one.\npub const IC: [[u8; 64]; ${vk.IC.length}] = [\n${vk.IC.map((p) => `    hex(b"${g1(p)}"),\n`).join("")}];\n`
  );
}

const zkeyAt = (n) => join(out, `${n}.zkey`);

/** Starts the setup of this circuit and adds the first contribution. */
async function begin(name) {
  await snarkjs.zKey.newZKey(files.r1cs, files.ptau, zkeyAt(0), quiet);
  await contribute(zkeyAt(0), zkeyAt(1), name);
}

/** The randomness never leaves the memory of this process. */
async function contribute(from, to, name) {
  await snarkjs.zKey.contribute(from, to, name, randomBytes(64).toString("hex"), quiet);
  console.log(`${name}: ${digest("sha256", to)}`);
}

/** Adds the beacon to the last contribution and writes every file that depends on the keys. */
async function finish(last, contributors) {
  if (!(await snarkjs.zKey.verifyFromR1cs(files.r1cs, files.ptau, last, quiet))) throw new Error("the last contribution does not belong to this circuit");
  const beacon = await laterLedger();
  mkdirSync(keys, { recursive: true });
  await snarkjs.zKey.beacon(last, files.zkey, `ledger ${beacon.sequence}`, beacon.hash, BEACON_ROUNDS, quiet);
  writeFileSync(files.wasm, readFileSync(join(out, "limits_js", "limits.wasm")));
  const vk = await snarkjs.zKey.exportVerificationKey(files.zkey, quiet);
  writeFileSync(files.vk, `${JSON.stringify(vk, null, 1)}\n`);
  const record = {
    powersOfTau: PTAU,
    contributors,
    lastContributionSha256: digest("sha256", last),
    beacon: { network: "testnet", ...beacon, rounds: BEACON_ROUNDS },
    circuitSha256: digest("sha256", join(here, "limits.circom")),
    zkeySha256: digest("sha256", files.zkey),
    wasmSha256: digest("sha256", files.wasm),
  };
  writeFileSync(files.record, `${JSON.stringify(record, null, 2)}\n`);
  writeFileSync(files.rust, rustKey(vk));
}

async function check() {
  const problems = [];
  const expect = (ok, text) => ok || problems.push(text);
  const record = JSON.parse(readFileSync(files.record, "utf8"));
  expect(digest("sha256", files.zkey) === record.zkeySha256, "limits.zkey is not the recorded file");
  expect(digest("sha256", files.wasm) === record.wasmSha256, "limits.wasm is not the recorded file");
  expect(digest("sha256", join(out, "limits_js", "limits.wasm")) === record.wasmSha256, "the circuit compiles to another limits.wasm");
  expect(await snarkjs.zKey.verifyFromR1cs(files.r1cs, files.ptau, files.zkey, quiet), "limits.zkey does not belong to this circuit and setup");
  const vk = await snarkjs.zKey.exportVerificationKey(files.zkey, quiet);
  expect(JSON.stringify(vk) === JSON.stringify(JSON.parse(readFileSync(files.vk, "utf8"))), "verification-key.json is not the key of limits.zkey");
  expect(readFileSync(files.rust, "utf8").replaceAll("\r\n", "\n") === rustKey(vk), "key.rs in the contract is not the key of limits.zkey");
  if (problems.length) throw new Error(problems.join("\n"));
  console.log("The circuit, its proving key and the key in the contract belong together.");
}

const [step, ...rest] = process.argv.slice(2);
if (step === "contribute") {
  await contribute(rest[0], rest[1], rest[2]);
  process.exit(0);
}
compile();
await powersOfTau();
if (step === "begin") await begin(rest[0]);
else {
  if (step === "finish") await finish(rest[0], rest.slice(1));
  await check();
}
process.exit(0);

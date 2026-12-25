#!/usr/bin/env node
// Writes what the documents repeat from deployments/testnet.json: the tables of docs/TECHNICAL.md
// (contracts, proofs, what each step cost) and the code hashes and proofs in llms.txt.
//
//   node scripts/update-docs.mjs           write them (reads the fees from Horizon)
//   node scripts/update-docs.mjs --check   fail when a table is out of date, or a document links to a
//                                          transaction or contract that is not on record
//
// Needs a built SDK (`pnpm build`).
import fs from "node:fs";
import path from "node:path";
import { numberedProofs } from "../packages/sdk/dist/index.js";

const ROOT = path.resolve(import.meta.dirname, "..");
const DOC = "docs/TECHNICAL.md";
const LLMS = "llms.txt";
const DOCS = [LLMS, "README.md", "ARCHITECTURE.md", "SECURITY.md", "DIFFICULTIES.md", "AUDIT_REPORT.md", "CONTRIBUTING.md", "skill.md", DOC];
const EXPLORER = "https://stellar.expert/explorer/testnet";
const HORIZON = "https://horizon-testnet.stellar.org";

const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");
const deploy = JSON.parse(read("deployments/testnet.json"));
const controls = JSON.parse(read("deployments/p30-bug-controls.json"));
const { contracts: c, wasmHashes: w, proofs: p } = deploy;

const table = (head, rows) => [`| ${head.join(" | ")} |`, `|${"---|".repeat(head.length)}`, ...rows.map((r) => `| ${r.join(" | ")} |`)].join("\n");
const contract = (id) => `[\`${id}\`](${EXPLORER}/contract/${id})`;
const tx = (hash) => `[\`${hash.slice(0, 8)}\`](${EXPLORER}/tx/${hash})`;

function contractTable() {
  const own = [
    ["`parsec-price-guard` (Reflector, RedStone, Chainlink; two have to agree)", c.priceGuardId, w.priceGuard],
    ["`parsec-redstone-adapter`", c.redstoneAdapterId, w.redstoneAdapter],
    ["`parsec-chainlink-adapter`", c.chainlinkAdapterId, w.chainlinkAdapter],
    ["`parsec-fleet-manager`", c.fleetManagerId, w.fleetManager],
    ["`parsec-stop-card` (one for everybody, with the signature alarm)", c.stopCardId, w.stopCard],
    ["The same code for drills of the alarm", c.drillStopCardId, w.stopCard],
    ["`parsec-hidden-limits` (one for everybody)", c.hiddenLimitsId, w.hiddenLimits],
    ["`parsec-usd-policy` (one for everybody)", c.usdPolicyId, w.usdPolicy],
    ["OpenZeppelin's example of a signature checker, unchanged, for trial accounts", c.smartAccountVerifierId, w.smartAccountVerifier],
    ["OpenZeppelin's example account, unchanged (this one is of Proof #27)", p.existingAccount.account, w.smartAccount],
    ["`parsec-batch`", c.batchId, w.batch],
    ["`parsec-channel`", c.channelId, w.channel],
    ["`parsec-kill-switch` (one per owner; this one is of Proof #16)", p.killSwitch.killSwitchId, w.killSwitch],
    ["Vault Alpha (`parsec-treasury` through the fleet manager)", c.treasuryVaults[0], w.treasury],
    ["Vault Beta", c.treasuryVaults[1], w.treasury],
    ["Vault Gamma", c.treasuryVaults[2], w.treasury],
    ["Fleet vault of the hosted live agent", c.liveVaultId, w.treasury],
    [`${c.fleetVaults.length - 4} more fleet vaults`, "listed as `contracts.fleetVaults`", w.treasury],
    ["x402 vault (`parsec-treasury` with its own code)", c.x402VaultId, w.treasury],
    ["Control vault for the Protocol 30 host bug (no funds)", controls.controlVault.contractId, w.treasury],
    ["`parsec-lockdown-wasm`, what the fleet runs while it is stopped", "uploaded only", w.lockdown],
  ];
  return table(["Contract", "Address on Testnet", "SHA-256 of the code"], own.map(([name, id, hash]) => [name, /^C[A-Z2-7]{55}$/.test(id) ? contract(id) : id, `\`${hash}\``]));
}

/** Refusals of a proof: every transaction in it that carries a contract error. */
const refusals = (value) => {
  if (!value || typeof value !== "object") return [];
  if (Array.isArray(value)) return value.flatMap(refusals);
  const own = value.contractError && value.txHash ? [value] : [];
  return [...own, ...Object.values(value).flatMap(refusals)];
};
function proofTable() {
  const rows = numberedProofs(p).map(({ number, label, fn, proof }) => {
    const { cpuInstructions, ...rest } = proof;
    const refused = refusals(rest).map((r) => `\`${/#\d+/.exec(r.contractError)?.[0]}\` ${tx(r.txHash)}`);
    return [number, `${label}${cpuInstructions ? ` (${cpuInstructions.toLocaleString("en-US")} CPU)` : ""}`, `\`${fn}\``, tx(proof.txHash), refused.join(", ")];
  });
  return table(["#", "What happened", "Function", "Transaction", "Refused on the ledger"], rows);
}

async function costTable() {
  const pqc = "ML-DSA-65";
  const agent = "the agent's key";
  const steps = [
    ["Open a switch, a stop card and a wallet with its rules and first deposits, in one transaction", pqc, p.alarmDrill.openTxHash],
    ["Open three wallets at once", pqc, p.threeWallets.txHash],
    ["Set an agent's limits and payee list", pqc, p.setAgentPolicy.txHash],
    ["First deposit, split 70/20/10", "the depositor", p.depositMuxed.txHash],
    ["Agent pays an x402 seller", agent, p.x402AgentPayment.txHash],
    ["Agent pays a merchant on its list", agent, p.agentSpend.txHash],
    ["Agent shows hidden limits with a zero-knowledge proof", agent, p.hiddenLimits.txHash],
    ["A payment over the limit, refused on the ledger", agent, p.x402AgentPayment.blocked.overCap.txHash],
    ["Withdraw from the cold bucket", pqc, p.pqWithdraw.txHash],
    [`Stop ${c.fleetVaults.length} vaults`, pqc, p.activateFleetLockdown.txHash],
    ["Stop every wallet of one owner", pqc, p.killSwitch.txHash],
    ["Put limits and a stop card on an account that was there before", "the account's owner", p.existingAccount.txHash],
    ["Stop everything with the card", "nobody: the secret on the paper", p.stopCard.txHash],
    ["Settle a stream of 10 tokens", "the buyer's vouchers", p.settleVoucher.txHash],
  ];
  const fees = await Promise.all(
    steps.map(async ([, , hash]) => {
      const res = await fetch(`${HORIZON}/transactions/${hash}`, { signal: AbortSignal.timeout(20_000) });
      if (!res.ok) throw new Error(`Horizon answered HTTP ${res.status} for ${hash}`);
      return (Number((await res.json()).fee_charged) / 1e7).toFixed(5);
    })
  );
  return table(["Step", "Fee in XLM", "Signed with", "Transaction"], steps.map(([step, who, hash], i) => [step, fees[i], who, tx(hash)]));
}

const between = (text, name, body) => {
  const [from, to] = [`<!-- ${name} -->\n`, `\n<!-- /${name} -->`];
  const start = text.indexOf(from);
  const end = text.indexOf(to);
  if (start < 0 || end < start) throw new Error(`${DOC} has no ${name} block`);
  return body === undefined ? text.slice(start + from.length, end) : text.slice(0, start + from.length) + body + text.slice(end);
};

/** Puts `body` under a heading of llms.txt, up to the next heading. */
const under = (text, heading, body) => {
  const start = text.indexOf(`## ${heading}\n`);
  const end = text.indexOf("\n\n## ", start);
  if (start < 0 || end < 0) throw new Error(`${LLMS} has no section ${heading}`);
  return `${text.slice(0, start)}## ${heading}\n${body}${text.slice(end)}`;
};
function llmsText() {
  const hashes = Object.entries(w).map(([name, hash]) => `- ${name}: ${hash}`);
  const proofs = numberedProofs(p).map(({ number, label, fn, proof }) => `- ${number}. ${label} (${fn}${proof.cpuInstructions ? `, ${proof.cpuInstructions.toLocaleString("en-US")} CPU instructions` : ""}): ${proof.txHash}`);
  return under(under(read(LLMS), "WASM hashes", hashes.join("\n")), "Recorded proof transactions (all SUCCESS on Testnet)", proofs.join("\n"));
}

const before = read(DOC);
const after = between(between(before, "contracts", contractTable()), "proofs", proofTable());
if (process.argv.includes("--check")) {
  const problems = after === before && llmsText() === read(LLMS) ? [] : ["docs/TECHNICAL.md or llms.txt differs from deployments/testnet.json; run node scripts/update-docs.mjs"];
  // The first two transactions of the project came before the recorded deployment.
  const first = ["b1e4fe6b10073fac59cdef4dac03c8ddf75bc3a5a156a55e34814c18e5332698", "b9f6531b22e5f05df6e615f815f587c8a994e5de764c25960fd05133786d4141"];
  const record = JSON.stringify([deploy, controls, first]);
  for (const file of DOCS) {
    for (const [, kind, id] of read(file).matchAll(/stellar\.expert\/explorer\/testnet\/(tx|contract)\/([0-9a-f]{64}|C[A-Z2-7]{55})/g)) {
      if (!record.includes(id)) problems.push(`${file}: ${kind} ${id.slice(0, 12)}... is not on record`);
    }
    for (const [id] of read(file).matchAll(/\bC[A-Z2-7]{55}\b/g)) if (!record.includes(id)) problems.push(`${file}: contract ${id.slice(0, 12)}... is not on record`);
  }
  for (const problem of new Set(problems)) console.error(problem);
  if (problems.length === 0) console.log("The documents agree with deployments/testnet.json");
  process.exit(problems.length ? 1 : 0);
}
fs.writeFileSync(path.join(ROOT, DOC), between(after, "costs", await costTable()), "utf8");
fs.writeFileSync(path.join(ROOT, LLMS), llmsText(), "utf8");
console.log(`${DOC} and ${LLMS} are up to date`);

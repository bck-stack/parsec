// Proof #16: one ML-DSA-65 signature stops every agent of an owner, whoever built the account.
//
//   1. parsec-batch opens a kill switch and a Parsec wallet in one transaction, then a second wallet
//      on the same switch.
//   2. An OpenZeppelin smart account attaches the switch as a policy of its default rule. Its Wasm is
//      the example of stellar-contracts, built from an unmodified checkout (scripts/fixtures/oz).
//   3. All three agents pay the merchant.
//   4. The owner signs `pq_freeze_all` once. All three payments are refused, each as a FAILED
//      transaction anyone can look up.
//   5. The owner signs `pq_resume_all`, and the OpenZeppelin account pays again.
//
// Needs PARSEC_FEE_PAYER_SECRET from the local .env. Every other key is made here and dropped.
// The proof is written to deployments/testnet.json as `proofs.killSwitch`.
//
// Usage: node scripts/prove-kill-switch.mjs
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  StellarSdk,
  buildOpeningOrders,
  buildSwitchAction,
  bytesToHex,
  computeDeployedContractId,
  generatePqKeypair,
  signPqAction,
} from "../packages/sdk/dist/index.js";

const { Address, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, hash, nativeToScVal, rpc, xdr } = StellarSdk;
const ROOT = path.resolve(import.meta.dirname, "..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const OZ_DIR = path.join(ROOT, "scripts/fixtures/oz");
const load = (rel) => import(pathToFileURL(path.join(ROOT, "apps/api/dist", rel)).href);
const explorer = (txHash) => `https://stellar.expert/explorer/testnet/tx/${txHash}`;
const PAYMENT_STROOPS = 500_000n;
/** ContractError of the switch, and of a vault that follows one. */
const SWITCH_FROZEN = 4;
const VAULT_FLEET_LOCKED = 24;

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function envSecret(name) {
  if (process.env[name]) return process.env[name];
  const line = fs.readFileSync(path.join(ROOT, ".env"), "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
  assert(line, `${name} is not set (pnpm deploy:testnet writes it to .env)`);
  return line.slice(name.length + 1).trim();
}

const address = (a) => Address.fromString(a).toScVal();
const symbol = (s) => xdr.ScVal.scvSymbol(s);
const struct = (fields) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: symbol(k), val })));

async function main() {
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const { xlmSacId, usdcSacId } = deploy.contracts;
  const { networkPassphrase, rpcUrl, merchantPublicKey: merchant } = deploy;
  process.env.PARSEC_FEE_PAYER_SECRET = envSecret("PARSEC_FEE_PAYER_SECRET");
  const sponsor = Keypair.fromSecret(process.env.PARSEC_FEE_PAYER_SECRET);
  const server = new rpc.Server(rpcUrl);

  const { loadApiConfig } = await load("config.js");
  const { LiveStellarRelay } = await load("relay.js");
  const { createParsecX402Facilitator } = await load("x402.js");
  const { createRefusalRecorder } = await load("refusal.js");
  const { createVaultWallet } = await load("agent.js");
  const relay = new LiveStellarRelay(loadApiConfig());

  /** Signs `tx` with the sponsor, sends it and waits for the ledger. */
  const send = async (tx, expected = "SUCCESS") => {
    tx.sign(sponsor);
    const sent = await server.sendTransaction(tx);
    assert(sent.status === "PENDING", `transaction not accepted: ${JSON.stringify(sent.errorResult ?? sent.status)}`);
    const done = await server.pollTransaction(sent.hash, { attempts: 40 });
    assert(done.status === expected, `${sent.hash} is ${done.status}, expected ${expected}`);
    return { txHash: sent.hash, ledger: done.ledger, returnValue: done.returnValue, events: done.diagnosticEventsXdr ?? [] };
  };
  const build = async (op, sorobanData) => {
    const tx = new TransactionBuilder(await server.getAccount(sponsor.publicKey()), { fee: "1000000", networkPassphrase }).addOperation(op).setTimeout(60);
    return (sorobanData ? tx.setSorobanData(sorobanData) : tx).build();
  };
  const submit = async (op) => send(await server.prepareTransaction(await build(op)));

  const owner = generatePqKeypair("ml-dsa-65");
  const signature = (message) => signPqAction(owner.secretKey, "ml-dsa-65", message).signature;
  const fresh = () => {
    const salt = new Uint8Array(crypto.randomBytes(32));
    return { saltHex: bytesToHex(salt), contractId: computeDeployedContractId({ deployer: sponsor.publicKey(), salt, networkPassphrase }) };
  };
  const facilitator = createParsecX402Facilitator({ feePayerSecret: sponsor.secret(), rpcUrl, networkPassphrase });
  const refusals = createRefusalRecorder({ feePayerSecret: sponsor.secret(), rpcUrl, networkPassphrase, submit: (job) => job() });

  // 1. Two Parsec wallets on one switch, each with an agent of its own.
  const killSwitch = fresh();
  const wallets = [];
  for (const [i, sw] of [killSwitch, { contractId: killSwitch.contractId }].entries()) {
    const agent = Keypair.random();
    const wallet = fresh();
    const orders = buildOpeningOrders({
      networkPassphrase,
      contractId: wallet.contractId,
      policy: {
        agent: agent.publicKey(),
        dailyUsdCapE7: 50_000_000n,
        perTxUsdCapE7: 10_000_000n,
        minIntervalSecs: 0n,
        allowlist: [merchant],
        expiresAt: BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400),
        revoked: false,
        keySigns: true,
      },
      tokens: [
        { tokenId: xlmSacId, symbol: "XLM" },
        { tokenId: usdcSacId, symbol: "USDC" },
      ],
      reconciler: sponsor.publicKey(),
    });
    const { txs } = await relay.openWallet({
      ...wallet,
      guardianPublicKey: owner.publicKey,
      killSwitch: sw,
      orders: orders.map((call) => ({ call, signature: signature(call.message) })),
    });
    console.log(`Wallet ${i + 1} ${wallet.contractId} opened: ${txs[0].txHash}`);
    const pays = createVaultWallet({ agentSecret: agent.secret(), vaultId: wallet.contractId, xlmSacId, rpcUrl, networkPassphrase, facilitator, supplier: merchant, refusals });
    wallets.push({ contractId: wallet.contractId, openTxHash: txs[0].txHash, pays });
  }

  // 2. The OpenZeppelin account: one Ed25519 agent, and the switch as the only policy of its rule.
  const wasm = (name) => fs.readFileSync(path.join(OZ_DIR, name));
  const upload = async (bytes) => {
    await submit(Operation.uploadContractWasm({ wasm: bytes }));
    return hash(bytes);
  };
  const create = async (wasmHash, constructorArgs) => {
    const res = await submit(Operation.createCustomContract({ address: Address.fromString(sponsor.publicKey()), wasmHash, salt: crypto.randomBytes(32), constructorArgs }));
    return { contractId: Address.fromScVal(res.returnValue).toString(), txHash: res.txHash };
  };
  const verifier = await create(await upload(wasm("multisig_ed25519_verifier_example.wasm")), []);
  const ozAgent = Keypair.random();
  const signer = xdr.ScVal.scvVec([symbol("External"), address(verifier.contractId), xdr.ScVal.scvBytes(ozAgent.rawPublicKey())]);
  const account = await create(await upload(wasm("multisig_account_example.wasm")), [
    xdr.ScVal.scvString("agent"),
    xdr.ScVal.scvVec([signer]),
    xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: address(killSwitch.contractId), val: xdr.ScVal.scvVoid() })]),
  ]);
  console.log(`OpenZeppelin account ${account.contractId} with the switch as its policy: ${account.txHash}`);
  await submit(Operation.invokeContractFunction({ contract: xlmSacId, function: "transfer", args: [address(sponsor.publicKey()), address(account.contractId), nativeToScVal(50_000_000n, { type: "i128" })] }));

  /** A transfer out of the OpenZeppelin account, signed the way its `__check_auth` asks for. */
  const ozPayment = async () => {
    const args = [address(account.contractId), address(merchant), nativeToScVal(PAYMENT_STROOPS, { type: "i128" })];
    const nonce = xdr.Int64.fromString(crypto.randomBytes(8).readBigInt64BE().toString());
    const signatureExpirationLedger = (await server.getLatestLedger()).sequence + 60;
    const rootInvocation = new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(xlmSacId).toScAddress(), functionName: "transfer", args })
      ),
      subInvocations: [],
    });
    const payload = hash(
      Buffer.from(
        xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({ networkId: hash(Buffer.from(networkPassphrase)), nonce, signatureExpirationLedger, invocation: rootInvocation })
        ).toXDR()
      )
    );
    const ruleIds = xdr.ScVal.scvVec([xdr.ScVal.scvU32(0)]);
    const digest = hash(Buffer.from(struct({ account: address(account.contractId), context_rule_ids: ruleIds, signature_payload: xdr.ScVal.scvBytes(payload) }).toXDR()));
    const signers = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signer, val: xdr.ScVal.scvBytes(ozAgent.sign(digest)) })]);
    const auth = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: Address.fromString(account.contractId).toScAddress(),
          nonce,
          signatureExpirationLedger,
          signature: struct({ context_rule_ids: ruleIds, signers }),
        })
      ),
      rootInvocation,
    });
    const nonceKey = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(account.contractId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
        durability: xdr.ContractDataDurability.temporary,
      })
    );
    return { op: Operation.invokeContractFunction({ contract: xlmSacId, function: "transfer", args, auth: [auth] }), nonceKey };
  };
  /** Codes that contracts raised, by contract. */
  const raisedBy = (events, contractId) =>
    events.flatMap((e) => {
      const { contractId: by, body } = e.event;
      const topics = body.value.topics;
      const error = topics?.[1];
      if (!by || error?.type !== "scvError" || Address.contract(Buffer.from(by.value)).toString() !== contractId) return [];
      return [error.value.value ?? error.value.contractCode];
    });

  // 3. Everybody pays.
  const paid = [];
  for (const w of wallets) {
    const r = await w.pays.pay(merchant, PAYMENT_STROOPS);
    assert(r.status === "paid", `wallet ${w.contractId} did not pay: ${JSON.stringify(r)}`);
    paid.push(r.txHash);
  }
  const first = await ozPayment();
  const prepared = await server.prepareTransaction(await build(first.op));
  const passedData = prepared.toEnvelope().v1.tx.ext.sorobanData;
  paid.push((await send(prepared)).txHash);
  console.log(`All three paid: ${paid.join(", ")}`);

  // 4. One signature.
  const turn = async (type, nonce) => {
    const call = buildSwitchAction({ networkPassphrase, contractId: killSwitch.contractId, nonce, action: { type } });
    const { txHash } = await relay.submitVaultAction({ contractId: killSwitch.contractId, call, nonce, publicKey: owner.publicKey, signature: signature(call.message) });
    const { ledger } = await server.getTransaction(txHash);
    return { txHash, ledger };
  };
  const freeze = await turn("freeze_all", 0n);
  console.log(`pq_freeze_all in ledger ${freeze.ledger}: ${freeze.txHash}`);
  const refused = [];
  for (const w of wallets) {
    const r = await w.pays.pay(merchant, PAYMENT_STROOPS);
    assert(r.status === "blocked" && r.contractError.code === VAULT_FLEET_LOCKED && r.txHash, `wallet ${w.contractId} was not refused with #24: ${JSON.stringify(r)}`);
    refused.push({ account: w.contractId, contractError: `#24 ${r.contractError.qualifiedName}`, txHash: r.txHash, explorerUrl: r.explorerUrl });
  }
  const second = await ozPayment();
  const good = new SorobanDataBuilder(passedData);
  const others = good.getReadWrite().filter((k) => k.toXDR("base64") !== first.nonceKey.toXDR("base64"));
  const failed = await send(await build(second.op, good.setReadWrite([...others, second.nonceKey]).build()), "FAILED");
  const codes = raisedBy(failed.events, killSwitch.contractId);
  assert(codes.includes(SWITCH_FROZEN), `the OpenZeppelin account was not refused by the switch: ${JSON.stringify(codes)}`);
  refused.push({ account: account.contractId, contractError: "#4 SwitchError::Frozen", txHash: failed.txHash, explorerUrl: explorer(failed.txHash) });
  console.log(`All three refused: ${refused.map((r) => r.txHash).join(", ")}`);

  // 5. And back.
  const resume = await turn("resume_all", 1n);
  const third = await ozPayment();
  const again = await submit(third.op);
  console.log(`pq_resume_all ${resume.txHash}, the OpenZeppelin account pays again: ${again.txHash}`);

  const doc = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const label = "Proof #16: one ML-DSA-65 signature stops two Parsec wallets and an OpenZeppelin smart account";
  doc.proofs.killSwitch = {
    label,
    txHash: freeze.txHash,
    explorerUrl: explorer(freeze.txHash),
    timestamp: new Date().toISOString(),
    ledger: freeze.ledger,
    killSwitchId: killSwitch.contractId,
    wallets: wallets.map(({ contractId, openTxHash }) => ({ contractId, openTxHash })),
    openZeppelinAccount: { contractId: account.contractId, deployTxHash: account.txHash, source: JSON.parse(fs.readFileSync(path.join(OZ_DIR, "source.json"), "utf8")) },
    paidBefore: paid,
    refused,
    resumeTxHash: resume.txHash,
    paidAfterResume: again.txHash,
  };
  doc.recentTxs = [{ label, txHash: freeze.txHash, explorerUrl: explorer(freeze.txHash), timestamp: doc.proofs.killSwitch.timestamp }, ...(doc.recentTxs ?? [])];
  fs.writeFileSync(DEPLOY_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err instanceof Error ? err.stack : err);
    process.exit(1);
  }
);

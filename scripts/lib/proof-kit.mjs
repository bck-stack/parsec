// What the proof scripts for wallets with an owner share: wallets opened through parsec-batch, orders
// signed by the owner's ML-DSA-65 key, and smart accounts built from an unmodified checkout of
// OpenZeppelin's stellar-contracts (scripts/fixtures/oz).
//
// Needs PARSEC_FEE_PAYER_SECRET from the local .env. Every other key is made here and dropped.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  StellarSdk,
  buildOpeningOrders,
  buildSwitchAction,
  buildVaultAction,
  bytesToHex,
  computeDeployedContractId,
  generatePqKeypair,
  signPqAction,
} from "../../packages/sdk/dist/index.js";
import { patientServer } from "./patient-server.mjs";

const { Address, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, hash, nativeToScVal, rpc, xdr } = StellarSdk;
const ROOT = path.resolve(import.meta.dirname, "../..");
const DEPLOY_PATH = path.join(ROOT, "deployments/testnet.json");
const OZ_DIR = path.join(ROOT, "scripts/fixtures/oz");
const load = (rel) => import(pathToFileURL(path.join(ROOT, "apps/api/dist", rel)).href);

export const PAYMENT_STROOPS = 500_000n;
export const explorer = (txHash) => `https://stellar.expert/explorer/testnet/tx/${txHash}`;
export const sha256Hex = (hex) => crypto.createHash("sha256").update(Buffer.from(hex, "hex")).digest("hex");
export const newSecret = () => crypto.randomBytes(32).toString("hex");

export function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function envSecret(name) {
  if (process.env[name]) return process.env[name];
  const line = fs.readFileSync(path.join(ROOT, ".env"), "utf8").split(/\r?\n/).find((l) => l.startsWith(`${name}=`));
  assert(line, `${name} is not set (pnpm deploy:testnet writes it to .env)`);
  return line.slice(name.length + 1).trim();
}

export const address = (a) => Address.fromString(a).toScVal();
export const symbol = (s) => xdr.ScVal.scvSymbol(s);
export const struct = (fields) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: symbol(k), val })));
export const i128 = (n) => nativeToScVal(n, { type: "i128" });
export const bytes32 = (hex) => xdr.ScVal.scvBytes(Buffer.from(hex, "hex"));

/** Codes that contracts raised in a transaction, by the contract that raised them. */
export const raisedBy = (events, contractId) =>
  events.flatMap((e) => {
    const { contractId: by, body } = e.event;
    const error = body.value.topics?.[1];
    if (!by || error?.type !== "scvError" || Address.contract(Buffer.from(by.value)).toString() !== contractId) return [];
    return [error.value.value ?? error.value.contractCode];
  });

/** Writes one proof into deployments/testnet.json. Other scripts may have written since this one started. */
export function saveProof(key, proof) {
  const doc = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const entry = { label: proof.label, txHash: proof.txHash, explorerUrl: explorer(proof.txHash), timestamp: new Date().toISOString() };
  doc.proofs[key] = { ...entry, ...proof };
  doc.recentTxs = [entry, ...(doc.recentTxs ?? []).filter((t) => t.label !== proof.label)];
  fs.writeFileSync(DEPLOY_PATH, JSON.stringify(doc, null, 2) + "\n", "utf8");
}

export async function openKit() {
  const deploy = JSON.parse(fs.readFileSync(DEPLOY_PATH, "utf8"));
  const { xlmSacId, usdcSacId, stopCardId } = deploy.contracts;
  const { networkPassphrase, rpcUrl, merchantPublicKey: merchant } = deploy;
  process.env.PARSEC_FEE_PAYER_SECRET = envSecret("PARSEC_FEE_PAYER_SECRET");
  const sponsor = Keypair.fromSecret(process.env.PARSEC_FEE_PAYER_SECRET);
  const server = patientServer(rpcUrl);

  const { loadApiConfig } = await load("config.js");
  const { LiveStellarRelay } = await load("relay.js");
  const { createParsecX402Facilitator } = await load("x402.js");
  const { createRefusalRecorder } = await load("refusal.js");
  const { createVaultWallet } = await load("agent.js");
  const relay = new LiveStellarRelay(loadApiConfig());

  /** Signs `tx`, sends it and waits for the ledger. */
  const send = async (tx, expected = "SUCCESS", signer = sponsor) => {
    tx.sign(signer);
    const sent = await server.sendTransaction(tx);
    assert(sent.status === "PENDING", `transaction not accepted: ${JSON.stringify(sent.errorResult ?? sent.status)}`);
    const done = await server.pollTransaction(sent.hash, { attempts: 40 });
    assert(done.status === expected, `${sent.hash} is ${done.status}, expected ${expected}`);
    return { txHash: sent.hash, ledger: done.ledger, returnValue: done.returnValue, events: done.diagnosticEventsXdr ?? [] };
  };
  const build = async (op, sorobanData, from = sponsor) => {
    const tx = new TransactionBuilder(await server.getAccount(from.publicKey()), { fee: "1000000", networkPassphrase }).addOperation(op).setTimeout(60);
    return (sorobanData ? tx.setSorobanData(sorobanData) : tx).build();
  };
  const submit = async (op, from = sponsor) => send(await server.prepareTransaction(await build(op, undefined, from)), "SUCCESS", from);
  const call = (contract, fn, args) => Operation.invokeContractFunction({ contract, function: fn, args });

  /** An account that has nothing to do with the owner or with Parsec. */
  const stranger = async () => {
    const kp = Keypair.random();
    const { ok } = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
    assert(ok, "Friendbot did not fund a new account");
    for (let i = 0; i < 15; i++) {
      if (await server.getAccount(kp.publicKey()).then(() => true, () => false)) return kp;
      await new Promise((r) => setTimeout(r, 1000));
    }
    throw new Error("the new account is not visible yet");
  };

  const owner = generatePqKeypair("ml-dsa-65");
  const signature = (message) => signPqAction(owner.secretKey, "ml-dsa-65", message).signature;
  const fresh = () => {
    const salt = new Uint8Array(crypto.randomBytes(32));
    return { saltHex: bytesToHex(salt), contractId: computeDeployedContractId({ deployer: sponsor.publicKey(), salt, networkPassphrase }) };
  };
  const facilitator = createParsecX402Facilitator({ feePayerSecret: sponsor.secret(), rpcUrl, networkPassphrase });

  /** Something that pays from `vaultId` with `agent`'s key. Every refusal goes on the ledger. */
  const payer = (agent, vaultId) =>
    createVaultWallet({
      agentSecret: agent.secret(),
      vaultId,
      xlmSacId,
      rpcUrl,
      networkPassphrase,
      facilitator,
      supplier: merchant,
      refusals: createRefusalRecorder({ feePayerSecret: sponsor.secret(), rpcUrl, networkPassphrase, submit: (job) => job() }),
    });

  /** Opens a wallet with one agent on `killSwitch`; the first wallet brings the switch and its card. */
  const openWallet = async (killSwitch, { perTxUsd = 1, dailyUsd = 5 } = {}) => {
    const agent = Keypair.random();
    const wallet = fresh();
    const orders = buildOpeningOrders({
      networkPassphrase,
      contractId: wallet.contractId,
      policy: {
        agent: agent.publicKey(),
        dailyUsdCapE7: BigInt(Math.round(dailyUsd * 1e7)),
        perTxUsdCapE7: BigInt(Math.round(perTxUsd * 1e7)),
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
    const { txHash } = await relay.openWallets({ guardianPublicKey: owner.publicKey, killSwitch, wallets: [{ ...wallet, orders: orders.map((c) => ({ call: c, signature: signature(c.message) })) }] });
    return { contractId: wallet.contractId, openTxHash: txHash, agent, nextNonce: BigInt(orders.length), pays: payer(agent, wallet.contractId) };
  };

  const ordered = async (contractId, orderCall, nonce, more = {}) => {
    const { txHash } = await relay.submitVaultAction({ contractId, call: orderCall, nonce, publicKey: owner.publicKey, signature: signature(orderCall.message), ...more });
    const { ledger } = await server.getTransaction(txHash);
    return { txHash, ledger };
  };
  /** An order of the owner to the switch, or to one wallet. */
  const orderSwitch = (contractId, nonce, action, more) => ordered(contractId, buildSwitchAction({ networkPassphrase, contractId, nonce, action }), nonce, more);
  const orderWallet = (wallet, action) => ordered(wallet.contractId, buildVaultAction({ networkPassphrase, contractId: wallet.contractId, nonce: wallet.nextNonce, action }), wallet.nextNonce++);

  /** One payment that has to go through. */
  const mustPay = async (pays, amount = PAYMENT_STROOPS) => {
    const r = await pays.pay(merchant, amount);
    assert(r.status === "paid", `a payment did not go through: ${JSON.stringify(r)}`);
    return r.txHash;
  };
  /** One payment that has to be refused with `code`, as a failed transaction. */
  const mustRefuse = async (pays, account, code, amount = PAYMENT_STROOPS, to = merchant) => {
    const r = await pays.pay(to, amount);
    assert(r.status === "blocked" && r.contractError.code === code && r.txHash, `not refused with #${code}: ${JSON.stringify(r)}`);
    return { account, contractError: `#${code} ${r.contractError.qualifiedName}`, txHash: r.txHash, explorerUrl: r.explorerUrl };
  };

  // --- Smart accounts from OpenZeppelin's own example ---

  const wasm = (name) => fs.readFileSync(path.join(OZ_DIR, name));
  const create = async (wasmHash, constructorArgs) => {
    const res = await submit(Operation.createCustomContract({ address: Address.fromString(sponsor.publicKey()), wasmHash, salt: crypto.randomBytes(32), constructorArgs }));
    return { contractId: Address.fromScVal(res.returnValue).toString(), txHash: res.txHash };
  };
  const upload = async (bytes) => {
    await submit(Operation.uploadContractWasm({ wasm: bytes }));
    return hash(bytes);
  };

  /**
   * A smart account as OpenZeppelin builds it: rule 0 is the owner's, rule 1 the agent's, for transfers
   * of XLM only. `policies` are attached to the agent's rule: `[contract, install parameter]`.
   */
  const openZeppelinAccount = async (policies) => {
    const verifier = await create(await upload(wasm("multisig_ed25519_verifier_example.wasm")), []);
    const [accountOwner, agent] = [Keypair.random(), Keypair.random()];
    const signerOf = (kp) => xdr.ScVal.scvVec([symbol("External"), address(verifier.contractId), xdr.ScVal.scvBytes(kp.rawPublicKey())]);
    const account = await create(await upload(wasm("multisig_account_example.wasm")), [xdr.ScVal.scvString("owner"), xdr.ScVal.scvVec([signerOf(accountOwner)]), xdr.ScVal.scvMap([])]);
    const id = account.contractId;

    /** `fn(args)` on `contract`, authorized by the account under one of its rules. */
    const authorized = async (kp, rule, contract, fn, args) => {
      const nonce = xdr.Int64.fromString(crypto.randomBytes(8).readBigInt64BE().toString());
      const signatureExpirationLedger = (await server.getLatestLedger()).sequence + 60;
      const rootInvocation = new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({ contractAddress: Address.fromString(contract).toScAddress(), functionName: fn, args })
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
      const ruleIds = xdr.ScVal.scvVec([xdr.ScVal.scvU32(rule)]);
      const digest = hash(Buffer.from(struct({ account: address(id), context_rule_ids: ruleIds, signature_payload: xdr.ScVal.scvBytes(payload) }).toXDR()));
      const signers = xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signerOf(kp), val: xdr.ScVal.scvBytes(kp.sign(digest)) })]);
      const auth = new xdr.SorobanAuthorizationEntry({
        credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
          new xdr.SorobanAddressCredentials({
            address: Address.fromString(id).toScAddress(),
            nonce,
            signatureExpirationLedger,
            signature: struct({ context_rule_ids: ruleIds, signers }),
          })
        ),
        rootInvocation,
      });
      const nonceKey = xdr.LedgerKey.contractData(
        new xdr.LedgerKeyContractData({
          contract: Address.fromString(id).toScAddress(),
          key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
          durability: xdr.ContractDataDurability.temporary,
        })
      );
      return { op: Operation.invokeContractFunction({ contract, function: fn, args, auth: [auth] }), nonceKey };
    };
    /** Something the owner of the account does, under rule 0. */
    const byOwner = async (contract, fn, args) => submit((await authorized(accountOwner, 0, contract, fn, args)).op);

    const kind = xdr.ScVal.scvVec([symbol("CallContract"), address(xlmSacId)]);
    const attached = xdr.ScVal.scvMap(
      [...policies].sort(([a], [b]) => Buffer.compare(StellarSdk.StrKey.decodeContract(a), StellarSdk.StrKey.decodeContract(b))).map(([contract, val]) => new xdr.ScMapEntry({ key: address(contract), val }))
    );
    await byOwner(id, "add_context_rule", [kind, xdr.ScVal.scvString("agent"), xdr.ScVal.scvVoid(), xdr.ScVal.scvVec([signerOf(agent)]), attached]);
    await submit(call(xlmSacId, "transfer", [address(sponsor.publicKey()), address(id), i128(50_000_000n)]));

    const payment = () => authorized(agent, 1, xlmSacId, "transfer", [address(id), address(merchant), i128(PAYMENT_STROOPS)]);
    /** Nonce and footprint of the last payment that went through: a refused one touches the same entries. */
    let passed = null;
    return {
      ...account,
      source: JSON.parse(fs.readFileSync(path.join(OZ_DIR, "source.json"), "utf8")),
      byOwner,
      async pay() {
        const p = await payment();
        const tx = await server.prepareTransaction(await build(p.op));
        const done = await send(tx);
        passed = { nonceKey: p.nonceKey, data: tx.toEnvelope().v1.tx.ext.sorobanData };
        return done.txHash;
      },
      /** The same payment, which policy `by` has to refuse with `code`. */
      async refused(by, code, name) {
        const p = await payment();
        const data = new SorobanDataBuilder(passed.data);
        const others = data.getReadWrite().filter((k) => k.toXDR("base64") !== passed.nonceKey.toXDR("base64"));
        const failed = await send(await build(p.op, data.setReadWrite([...others, p.nonceKey]).build()), "FAILED");
        const codes = raisedBy(failed.events, by);
        assert(codes.includes(code), `the account was not refused with #${code}: ${JSON.stringify(codes)}`);
        return { account: id, contractError: `#${code} ${name}`, txHash: failed.txHash, explorerUrl: explorer(failed.txHash) };
      },
    };
  };

  return { deploy, merchant, xlmSacId, stopCardId, networkPassphrase, rpcUrl, server, sponsor, owner, relay, submit, build, send, call, create, upload, stranger, fresh, openWallet, orderSwitch, orderWallet, payer, mustPay, mustRefuse, openZeppelinAccount };
}

export const run = (main) =>
  main().then(
    () => process.exit(0),
    (err) => {
      console.error(err instanceof Error ? err.stack : err);
      process.exit(1);
    }
  );

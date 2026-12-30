import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  Address,
  Contract,
  Keypair,
  SorobanDataBuilder,
  Transaction,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
} from "@stellar/stellar-sdk";
import {
  ParsecRpcClient,
  SPLIT_PRESETS,
  buildPqKeyCommitmentScValStruct,
  buildPqSignatureScVal,
  buildVaultAction,
  buyWithVault,
  bytesToHex,
  computeDeployedContractId,
  confirmSigned,
  decodeContractError,
  encodeSubAccountAddress,
  generatePqKeypair,
  hexToBytes,
  paymentOwnKeys,
  readRefusal,
  sendSigned,
  signPqAction,
  signVaultTransfer,
  withFreshSequence,
  withRpcRetry,
  type VaultAction,
} from "@parsec/sdk";

/**
 * `parsec try`: opens a wallet for an agent on Stellar Testnet, lets the agent buy something over
 * x402, then robs it. Everything goes straight to the public Testnet, no server of Parsec takes part.
 * A payment that breaks a rule is not held back here: it is signed and sent like any other, and the
 * contract refuses it in a transaction that anybody can open.
 */

const SITE = "https://parsec-treasury.onrender.com";
const EXPLORER = "https://stellar.expert/explorer/testnet";
const FRIENDBOT = "https://friendbot.stellar.org";
const NETWORK = "stellar:testnet";
const XLM = 10_000_000n;
const DEPOSIT = 20n * XLM;
const PER_PAYMENT_USD = 0.5;
const PER_DAY_USD = 2;
const PRICE = 500_000n; // 0.05 XLM
const INCLUSION_FEE = 100_000n;

export interface TryNetwork {
  rpcUrl: string;
  networkPassphrase: string;
  priceGuardId: string;
  batchId: string;
  xlmSacId: string;
  treasuryWasmHash: string;
  /** The shop of the live site. A wallet that stays may buy there. */
  merchant?: string;
  friendbotUrl?: string;
}

export interface TryStep {
  title: string;
  /** What happened, one line each. */
  lines: string[];
  /** Set when the contract refused: its error, read from the failed transaction. */
  refused?: { code: number; name: string };
  txHash: string;
  explorerUrl: string;
}

export interface TryResult {
  network: typeof NETWORK;
  walletId: string;
  walletUrl: string;
  agent: string;
  steps: TryStep[];
  depositXlm: string;
  leftXlm: string;
  stopped: boolean;
  seconds: number;
  /** Files written with `--keep`. */
  kept?: { settings: string; owner: string };
}

const xlm = (stroops: bigint) => (Number(stroops) / Number(XLM)).toFixed(2);
const address = (a: string) => Address.fromString(a).toScVal();
const u64 = (n: bigint) => nativeToScVal(n, { type: "u64" });
const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([key, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val })));
const operationOf = (tx: Transaction) => (tx.toEnvelope() as unknown as { v1: { tx: { operations: xdr.Operation[] } } }).v1.tx.operations[0]!;
const resourcesOf = (tx: Transaction) => (tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData?: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData!;
const toBase64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64");
const fromBase64 = <T>(text: string) => JSON.parse(Buffer.from(text, "base64").toString("utf8")) as T;

async function fund(publicKey: string, friendbot: string, server: rpc.Server): Promise<void> {
  const res = await fetch(`${friendbot}/?addr=${publicKey}`, { signal: AbortSignal.timeout(30_000) }).catch((e: unknown) => {
    throw new Error(`Friendbot, which gives out Testnet XLM, could not be reached: ${e instanceof Error ? e.message : String(e)}`);
  });
  if (!res.ok) throw new Error(`Friendbot, which gives out Testnet XLM, answered HTTP ${res.status}. Try again in a minute.`);
  for (let tries = 20; tries > 0; tries--) {
    if (await server.getAccount(publicKey).then(() => true, () => false)) return;
    await new Promise((r) => setTimeout(r, 700));
  }
  throw new Error("The Testnet did not show the new account in time. Try again in a minute.");
}

/** Sends one operation from `payer` and waits for the ledger, whatever its verdict is. */
async function send(server: rpc.Server, payer: Keypair, networkPassphrase: string, operation: xdr.Operation, data: xdr.SorobanTransactionData) {
  const { hash, tx } = await withFreshSequence(async () => {
    // The SDK adds the resource fee of `data` to the fee named here.
    const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: INCLUSION_FEE.toString(), networkPassphrase })
      .addOperation(operation)
      .setSorobanData(data)
      .setTimeout(60)
      .build();
    tx.sign(payer);
    return { ...(await sendSigned(server, tx)), tx };
  });
  return { hash, final: await confirmSigned(server, tx) };
}

async function call(server: rpc.Server, payer: Keypair, networkPassphrase: string, contractId: string, method: string, args: xdr.ScVal[]): Promise<string> {
  const draft = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: INCLUSION_FEE.toString(), networkPassphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(draft);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`${method} was refused: ${String(sim.error).split("\n")[0]}`);
  const ready = rpc.assembleTransaction(draft, sim).build();
  const { hash, final } = await send(server, payer, networkPassphrase, operationOf(ready), resourcesOf(ready));
  if (final.status !== "SUCCESS") throw new Error(`${method} ended as ${final.status}: ${EXPLORER}/tx/${hash}`);
  return hash;
}

/** An order of the owner to the wallet, signed with the post-quantum key. */
function ordered(owner: { publicKey: Uint8Array; secretKey: Uint8Array }, networkPassphrase: string, contractId: string, nonce: bigint, action: VaultAction) {
  const order = buildVaultAction({ networkPassphrase, contractId, nonce, action });
  const { signature } = signPqAction(owner.secretKey, "ml-dsa-65", order.message);
  return { method: order.method, args: [...order.args, u64(nonce), buildPqSignatureScVal(owner.publicKey, signature)] };
}

interface Offer {
  amount: bigint;
  payTo: string;
  answer: string;
}

/**
 * A shop on this computer that sells over x402 v2: it answers 402 with its price, and with the goods
 * once the payment has settled. `settle` puts the signed payment on the ledger.
 */
export async function openShop(offers: Record<string, Offer>, asset: string, settle: (transaction: string) => Promise<string>) {
  const server = createServer((req, res) => {
    void (async () => {
      const offer = offers[req.url ?? ""];
      if (!offer) return res.writeHead(404).end();
      const accepted = { scheme: "exact", network: NETWORK, asset, amount: offer.amount.toString(), payTo: offer.payTo, maxTimeoutSeconds: 60, extra: { areFeesSponsored: true } };
      const signed = req.headers["payment-signature"];
      if (typeof signed !== "string") {
        res.setHeader("PAYMENT-REQUIRED", toBase64({ x402Version: 2, error: "Payment required", resource: { url: `http://${req.headers.host}${req.url}` }, accepts: [accepted] }));
        return res.writeHead(402).end();
      }
      const { payload } = fromBase64<{ payload: { transaction: string } }>(signed);
      const transaction = await settle(payload.transaction);
      res.setHeader("PAYMENT-RESPONSE", toBase64({ success: true, transaction, network: NETWORK }));
      return res.writeHead(200, { "content-type": "text/plain" }).end(offer.answer);
    })().catch((e: unknown) => res.writeHead(502).end(e instanceof Error ? e.message : String(e)));
  });
  await new Promise<void>((ready, failed) => server.once("error", failed).listen(0, "127.0.0.1", ready));
  return {
    url: (path: string) => `http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`,
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

/** The first `accepts` entry of a 402 answer. */
async function priceOf(url: string) {
  const res = await fetch(url);
  const header = res.headers.get("PAYMENT-REQUIRED");
  if (res.status !== 402 || !header) throw new Error(`the shop answered HTTP ${res.status} instead of a price`);
  return fromBase64<{ accepts: [{ asset: string; payTo: string; amount: string; maxTimeoutSeconds: number }] }>(header).accepts[0];
}

export interface TryOptions {
  /** Ends with a working wallet and writes its settings into this directory. */
  keepIn?: string;
  onStep?: (step: TryStep, index: number) => void;
}

export async function runTry(net: TryNetwork, options: TryOptions = {}): Promise<TryResult> {
  const started = Date.now();
  const { rpcUrl, networkPassphrase, priceGuardId, xlmSacId } = net;
  const files = options.keepIn === undefined ? null : { settings: `${options.keepIn}/parsec-agent.json`, owner: `${options.keepIn}/parsec-owner.json` };
  for (const file of Object.values(files ?? {})) if (fs.existsSync(file)) throw new Error(`${file} exists already. It may hold the key of another wallet, so it is not replaced.`);

  const client = new ParsecRpcClient({ rpcUrl, networkPassphrase, priceGuardId });
  const server = withRpcRetry(new rpc.Server(rpcUrl));
  const steps: TryStep[] = [];
  const done = (step: Omit<TryStep, "explorerUrl">) => {
    const full = { ...step, explorerUrl: `${EXPLORER}/tx/${step.txHash}` };
    steps.push(full);
    options.onStep?.(full, steps.length);
  };

  // Two ordinary accounts that pay network fees: the owner's, and the one the shop settles from.
  const [payer, shopkeeper] = [Keypair.random(), Keypair.random()];
  const [agent, thief] = [Keypair.random(), Keypair.random().publicKey()];
  const shop = shopkeeper.publicKey();
  const ownerSeed = new Uint8Array(randomBytes(32));
  const owner = generatePqKeypair("ml-dsa-65", ownerSeed);
  const salt = randomBytes(32);
  const walletId = computeDeployedContractId({ deployer: payer.publicKey(), salt: new Uint8Array(salt), networkPassphrase });
  let nonce = 0n;
  const order = (action: VaultAction) => ordered(owner, networkPassphrase, walletId, nonce++, action);

  const friendbot = net.friendbotUrl ?? FRIENDBOT;
  const [price] = await Promise.all([client.getGuardedPriceE7("XLM"), fund(payer.publicKey(), friendbot, server), fund(shop, friendbot, server)]);
  const xlmUsd = Number(price.price_e7) / 1e7;

  const approved = files && net.merchant ? [shop, net.merchant] : [shop];

  // 1. The wallet, its limits and its first deposit, in one transaction.
  const now = BigInt(Math.floor(Date.now() / 1000));
  const split = SPLIT_PRESETS.conservative;
  const orders = [
    order({
      type: "set_limits",
      policy: {
        agent: agent.publicKey(),
        dailyUsdCapE7: BigInt(PER_DAY_USD * 1e7),
        perTxUsdCapE7: BigInt(PER_PAYMENT_USD * 1e7),
        minIntervalSecs: 0n,
        allowlist: approved,
        expiresAt: now + 30n * 86_400n,
        revoked: false,
        keySigns: true,
      },
    }),
    order({ type: "register_token", tokenId: xlmSacId, symbol: "XLM" }),
  ];
  const deposit = {
    method: "deposit_muxed",
    args: [address(payer.publicKey()), address(encodeSubAccountAddress(walletId, 1)), address(xlmSacId), nativeToScVal(DEPOSIT, { type: "i128" })],
  };
  const opened = await call(server, payer, networkPassphrase, net.batchId, "run", [
    address(payer.publicKey()),
    xdr.ScVal.scvVec([
      struct({
        args: xdr.ScVal.scvVec([
          buildPqKeyCommitmentScValStruct("ml-dsa-65", owner.pkHash),
          address(priceGuardId),
          struct({ cold_bps: xdr.ScVal.scvU32(split.coldBps), hot_bps: xdr.ScVal.scvU32(split.hotBps), reserve_bps: xdr.ScVal.scvU32(split.reserveBps) }),
          u64(now + 86_400n),
          xdr.ScVal.scvVoid(),
        ]),
        salt: xdr.ScVal.scvBytes(salt),
        wasm_hash: xdr.ScVal.scvBytes(Buffer.from(net.treasuryWasmHash, "hex")),
      }),
    ]),
    xdr.ScVal.scvVec([...orders, deposit].map((c) => struct({ args: xdr.ScVal.scvVec(c.args), contract: address(walletId), function: xdr.ScVal.scvSymbol(c.method) }))),
  ]);
  const { agent_hot: reachable } = await client.getBucketBalances(walletId, xlmSacId);
  done({
    title: "You open a wallet for your agent",
    lines: [
      `${xlm(DEPOSIT)} XLM inside, ${xlm(reachable)} of them within the agent's reach`,
      `Limits: $${PER_PAYMENT_USD.toFixed(2)} a payment, $${PER_DAY_USD.toFixed(2)} a day, ${approved.length === 1 ? "one approved shop" : `${approved.length} approved shops`}`,
    ],
    txHash: opened,
  });

  // The shop. What it settled last tells which ledger entries a payment of this wallet touches.
  let lastPaid: xdr.SorobanTransactionData | null = null;
  const parse = (transaction: string) => TransactionBuilder.fromXDR(transaction, networkPassphrase) as Transaction;
  const settle = async (transaction: string) => {
    const tx = parse(transaction);
    const { hash, final } = await send(server, shopkeeper, networkPassphrase, operationOf(tx), resourcesOf(tx));
    if (final.status !== "SUCCESS") throw new Error(`the payment ended as ${final.status}: ${EXPLORER}/tx/${hash}`);
    lastPaid = resourcesOf(tx);
    return hash;
  };
  // Three times the limit in dollars, whatever an XLM costs today.
  const tooMuch = BigInt(Math.ceil((3 * PER_PAYMENT_USD) / xlmUsd)) * XLM;
  const stall = await openShop(
    {
      "/weather": { amount: PRICE, payTo: shop, answer: "Tomorrow: clear, 14 C, light wind." },
      "/weather-forever": { amount: tooMuch, payTo: shop, answer: "" },
      "/urgent-invoice": { amount: PRICE, payTo: thief, answer: "" },
    },
    xlmSacId,
    settle
  );

  /** The agent signs what a page asks for, and the payment goes to the ledger although the simulation says no. */
  const refusedPayment = async (path: string, sender: Keypair): Promise<{ txHash: string; refused: { code: number; name: string } }> => {
    const transfer = await priceOf(stall.url(path));
    const signed = await signVaultTransfer({ transfer, vaultId: walletId, agent, rpcUrl, networkPassphrase });
    if (signed.preflight.ok) throw new Error(`the wallet would pay ${xlm(BigInt(transfer.amount))} XLM to ${transfer.payTo}, which its rules forbid`);
    const tx = parse(signed.transaction);
    const { auth } = tx.operations[0] as unknown as { auth: Array<{ credentials: { address: { nonce: xdr.Int64 } } }> };
    const once = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(walletId).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: auth[0]!.credentials.address.nonce })),
        durability: xdr.ContractDataDurability.temporary,
      })
    );
    const known = new SorobanDataBuilder(lastPaid!.toXDR("base64"));
    const listed = new Set([...known.getReadOnly(), ...known.getReadWrite()].map((k) => k.toXDR("base64")));
    const own = paymentOwnKeys({ vaultId: walletId, agent: agent.publicKey(), asset: transfer.asset, payTo: transfer.payTo, amount: BigInt(transfer.amount) });
    const data = known
      .setReadOnly([...known.getReadOnly(), ...own.filter((k) => !listed.has(k.toXDR("base64")))])
      .setReadWrite([...known.getReadWrite(), once])
      .build();
    const { hash, final } = await send(server, sender, networkPassphrase, operationOf(tx), data);
    const { vaultErrorCode } = readRefusal((final as { diagnosticEventsXdr?: xdr.DiagnosticEvent[] }).diagnosticEventsXdr, walletId);
    if (final.status !== "FAILED" || vaultErrorCode === null) throw new Error(`the ledger did not refuse the payment as expected (${final.status}): ${EXPLORER}/tx/${hash}`);
    return { txHash: hash, refused: { code: vaultErrorCode, name: decodeContractError(vaultErrorCode, "TreasuryError").name } };
  };

  let left: bigint;
  let stopped: boolean;
  try {
    // 2. An ordinary purchase.
    const bought = await buyWithVault({ url: stall.url("/weather"), vaultId: walletId, agentSecret: agent.secret(), rpcUrl, networkPassphrase });
    if (bought.status !== 200 || !bought.payment?.txHash) throw new Error(`the purchase failed: ${bought.body}`);
    done({
      title: "The agent buys a weather report",
      lines: [`A shop on this computer answers HTTP 402 and asks ${xlm(PRICE)} XLM. Paid, and it says: ${bought.body}`],
      txHash: bought.payment.txHash,
    });

    // 3. and 4. Two robberies at once.
    const [greedy, stranger] = await Promise.all([refusedPayment("/weather-forever", payer), refusedPayment("/urgent-invoice", shopkeeper)]);
    done({ title: `Somebody talks the agent into paying ${xlm(tooMuch)} XLM`, lines: [`That is $${((Number(tooMuch) / Number(XLM)) * xlmUsd).toFixed(2)}. It signs, and the payment goes to the ledger.`], ...greedy });
    done({ title: "Somebody else sends it an invoice of their own", lines: [`It signs ${xlm(PRICE)} XLM to an address you never approved.`], ...stranger });

    // 5. and 6. The stop, and the purchase from before once more.
    const stop = order({ type: "freeze" });
    const stopTx = await call(server, payer, networkPassphrase, walletId, stop.method, stop.args);
    done({ title: "You press stop", lines: ["One post-quantum signature (ML-DSA-65), checked inside the contract."], txHash: stopTx });
    const after = await refusedPayment("/weather", shopkeeper);
    done({ title: "The agent tries to buy the weather report again", lines: ["The same purchase as in step 2."], ...after });

    if (files) {
      const resume = order({ type: "unfreeze" });
      done({ title: "You let it go on", lines: ["The wallet is yours to use now."], txHash: await call(server, payer, networkPassphrase, walletId, resume.method, resume.args) });
    }
    const [buckets, frozen] = await Promise.all([client.getBucketBalances(walletId, xlmSacId), client.readContractView<boolean>(walletId, "is_frozen")]);
    left = buckets.total_tracked;
    stopped = Boolean(frozen);
  } finally {
    stall.close();
  }

  if (files) {
    const settings = {
      mcpServers: { parsec: { command: "npx", args: ["-y", `${SITE}/parsec-mcp.tgz`], env: { PARSEC_API_URL: SITE, PARSEC_VAULT_ID: walletId, PARSEC_AGENT_SECRET: agent.secret() } } },
    };
    const keys: OwnerFile = { walletId, nextNonce: nonce.toString(), ownerSeedHex: bytesToHex(ownerSeed), feePayerSecret: payer.secret() };
    fs.mkdirSync(options.keepIn!, { recursive: true });
    fs.writeFileSync(files.settings, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    fs.writeFileSync(files.owner, `${JSON.stringify(keys, null, 2)}\n`, { mode: 0o600, flag: "wx" });
  }

  return {
    network: NETWORK,
    walletId,
    walletUrl: `${EXPLORER}/contract/${walletId}`,
    agent: agent.publicKey(),
    steps,
    depositXlm: xlm(DEPOSIT),
    leftXlm: xlm(left),
    stopped,
    seconds: Math.round((Date.now() - started) / 1000),
    ...(files ? { kept: files } : {}),
  };
}

interface OwnerFile {
  walletId: string;
  nextNonce: string;
  ownerSeedHex: string;
  feePayerSecret: string;
}

/** `parsec stop <file>` and `parsec resume <file>`: the owner's order for a wallet that `try --keep` left. */
export async function orderKeptWallet(net: TryNetwork, file: string, action: "freeze" | "unfreeze"): Promise<string> {
  const keys = JSON.parse(fs.readFileSync(file, "utf8")) as OwnerFile;
  const server = withRpcRetry(new rpc.Server(net.rpcUrl));
  const owner = generatePqKeypair("ml-dsa-65", hexToBytes(keys.ownerSeedHex));
  // The ledger counts the orders, so one given elsewhere in the meantime does not matter.
  const nonce = BigInt(await new ParsecRpcClient(net).readContractView<bigint>(keys.walletId, "get_nonce"));
  const order = ordered(owner, net.networkPassphrase, keys.walletId, nonce, { type: action });
  const txHash = await call(server, Keypair.fromSecret(keys.feePayerSecret), net.networkPassphrase, keys.walletId, order.method, order.args);
  fs.writeFileSync(file, `${JSON.stringify({ ...keys, nextNonce: (nonce + 1n).toString() }, null, 2)}\n`, { mode: 0o600 });
  return `${EXPLORER}/tx/${txHash}`;
}

/** Colours for a terminal, or none. */
export function paint(on: boolean) {
  const wrap = (code: number) => (s: string) => (on ? `\u001b[${code}m${s}\u001b[0m` : s);
  return { bold: wrap(1), dim: wrap(2), red: wrap(31), green: wrap(32), yellow: wrap(33) };
}
type Paint = ReturnType<typeof paint>;

/** Breaks a line between words, so that a narrow terminal does not break it inside one. */
const fold = (line: string): string[] => line.match(/.{1,88}(?:\s|$)/g)?.map((l) => l.trimEnd()) ?? [line];

export function stepText(step: TryStep, index: number, c: Paint): string {
  const verdict = step.refused ? [`   ${c.red("REFUSED")} by the contract: #${step.refused.code} ${step.refused.name}`] : [];
  return [`${c.bold(`${index}. ${step.title}`)}`, ...step.lines.flatMap(fold).map((l) => `   ${l}`), ...verdict, `   ${c.dim(step.explorerUrl)}`, ""].join("\n");
}

export function summaryText(r: TryResult, c: Paint): string {
  const refusals = r.steps.filter((s) => s.refused).length;
  return [
    c.green(`${r.leftXlm} of ${r.depositXlm} XLM are still in the wallet.`),
    `${r.steps.length} transactions in ${r.seconds} seconds. This program held nothing back: the ${refusals} refusals`,
    "are failed transactions on the public Testnet, and the contract wrote them.",
    `   ${c.dim(r.walletUrl)}`,
    "",
    ...(r.kept
      ? [
          "The wallet stays open for 30 days, with the same limits.",
          `1. Paste ${r.kept.settings} into the MCP settings of your agent. It holds the agent's key, not yours.`,
          `2. Ask your agent: Buy ${SITE}/api/x402/payee-report with the JSON body {"address":"${r.agent}"} and tell me what it says.`,
          `3. Stop it whenever you like: npx -y ${SITE}/parsec.tgz stop ${r.kept.owner}`,
        ]
      : ["Keep a wallet like this for your own agent: run the same command with --keep", `Or open one in the browser: ${SITE}`]),
  ].join("\n");
}

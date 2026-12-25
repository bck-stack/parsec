import { afterEach, describe, expect, it, vi } from "vitest";
import {
  Account,
  Address,
  Keypair,
  Operation,
  SorobanDataBuilder,
  type Transaction,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { createVaultWallet } from "../src/agent.js";
import { createRefusalRecorder } from "../src/refusal.js";
import { createParsecX402Facilitator } from "../src/x402.js";
import { contractErrorCodeFromEvents, paymentOwnKeys, readRefusal } from "@parsec/sdk";

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SWITCH = "CA7I574TQPR2F5KPAVA4ZGMPPEXMGYHDUDY2HZIW2CS4DMFGLYY7OJHT";
const payer = Keypair.random();
const agent = Keypair.random();

/** What a node reports for a contract that raised `code`. */
const errorEvent = (contractId: string, code: number, data = xdr.ScVal.scvVoid()) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: (Address.fromString(contractId).toScAddress() as unknown as { contractId: xdr.ContractId }).contractId,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data })
      ),
    }),
  });

describe("readRefusal", () => {
  it("reads the vault's own error and ignores what the token reports after it", () => {
    expect(readRefusal([errorEvent(VAULT, 13), errorEvent(TOKEN, 9)], VAULT)).toEqual({ vaultErrorCode: 13, tokenError: null });
  });

  it("does not mistake the token's #10 for the vault's", () => {
    expect(readRefusal([errorEvent(TOKEN, 10)], VAULT)).toEqual({ vaultErrorCode: null, tokenError: "the vault does not hold that much" });
    expect(readRefusal([errorEvent(VAULT, 10)], VAULT)).toEqual({ vaultErrorCode: 10, tokenError: null });
  });

  it("reads what the vault answered, not what the switch it asked answered", () => {
    // The order of transaction fb45dc85a29a6c60499340a0bbd1736a251fdb9802c1c696f9927ff7360e67d2 on Testnet.
    const asked = errorEvent(VAULT, 10, nativeToScVal(["contract try_call failed", "charge"]));
    const events = [errorEvent(SWITCH, 10), asked, errorEvent(VAULT, 30), errorEvent(TOKEN, 30)];
    expect(readRefusal(events, VAULT).vaultErrorCode).toBe(30);
    expect(contractErrorCodeFromEvents(events)).toBe(30);
    // The vault went on after that answer, and the token refused.
    expect(readRefusal([errorEvent(SWITCH, 10), asked, errorEvent(TOKEN, 10)], VAULT)).toEqual({ vaultErrorCode: null, tokenError: "the vault does not hold that much" });
  });

  it("answers nothing without a contract error", () => {
    expect(readRefusal([], VAULT)).toEqual({ vaultErrorCode: null, tokenError: null });
    expect(readRefusal(undefined, VAULT)).toEqual({ vaultErrorCode: null, tokenError: null });
  });
});

describe("a payment turned down after the wallet had allowed it", () => {
  afterEach(() => vi.restoreAllMocks());
  const facilitator = () => createParsecX402Facilitator({ feePayerSecret: payer.secret(), rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK });
  const refusal = (...events: xdr.DiagnosticEvent[]) => ({ error: "HostError: Error(Auth, InvalidAction)\nEvent log", events, latestLedger: 50 }) as never;
  const allowed = { _parsed: true, transactionData: new SorobanDataBuilder(), minResourceFee: "100", result: { auth: [], retval: xdr.ScVal.scvVoid() }, events: [], latestLedger: 50 } as never;

  it("is explained by the contract that said no", async () => {
    const simulate = vi.spyOn(rpc.Server.prototype, "simulateTransaction");
    const payload = { payload: { transaction: await payment(5n, "55", []) } } as never;
    simulate.mockResolvedValueOnce(refusal(errorEvent(SWITCH, 4), errorEvent(VAULT, 24)));
    expect(await facilitator().explainSimulationFailure(payload)).toMatchObject({ code: 24, name: "FleetLockedDown" });
    simulate.mockResolvedValueOnce(refusal(errorEvent(TOKEN, 10)));
    expect(await facilitator().explainSimulationFailure(payload)).toMatchObject({ code: -1, firstLine: "the vault does not hold that much" });
  });

  it("reaches the agent as the wallet's refusal, not as a code of the payment service", async () => {
    vi.spyOn(rpc.Server.prototype, "getHealth").mockResolvedValue({ latestLedger: 50 } as never);
    const service = { ...facilitator(), settle: vi.fn(async () => ({ success: false, errorReason: "invalid_exact_stellar_payload_simulation_failed" }) as never) };
    const wallet = createVaultWallet({ agentSecret: agent.secret(), vaultId: VAULT, xlmSacId: TOKEN, rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK, facilitator: service, supplier: payer.publicKey() });
    const simulate = vi.spyOn(rpc.Server.prototype, "simulateTransaction");
    simulate.mockResolvedValueOnce(allowed).mockResolvedValueOnce(refusal(errorEvent(VAULT, 24)));
    expect(await wallet.pay(payer.publicKey(), 5n)).toMatchObject({ status: "blocked", contractError: { code: 24 } });
    simulate.mockResolvedValueOnce(allowed).mockResolvedValueOnce(allowed);
    expect(await wallet.pay(payer.publicKey(), 5n)).toEqual({ status: "failed", reason: "the payment service did not take it (invalid_exact_stellar_payload_simulation_failed)" });
  });
});

/** A vault payment signed with its agent's key, with the footprint a passing simulation returns. */
async function payment(amount: bigint, nonce: string, footprint: xdr.LedgerKey[]) {
  const args = [nativeToScVal(VAULT, { type: "address" }), nativeToScVal(payer.publicKey(), { type: "address" }), nativeToScVal(amount, { type: "i128" })];
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({ address: Address.fromString(VAULT).toScAddress(), nonce: xdr.Int64.fromString(nonce), signatureExpirationLedger: 100, signature: xdr.ScVal.scvVoid() })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(TOKEN).toScAddress(), functionName: "transfer", args })
      ),
      subInvocations: [],
    }),
  });
  const auth = [await authorizeEntry(unsigned, agent, 100, NETWORK)];
  return new TransactionBuilder(new Account(payer.publicKey(), "0"), { fee: "100", networkPassphrase: NETWORK })
    .addOperation(Operation.invokeContractFunction({ contract: TOKEN, function: "transfer", args, auth }))
    .setSorobanData(new SorobanDataBuilder().setReadWrite(footprint).setResources(1000, 100, 100).build())
    .setTimeout(60)
    .build()
    .toXDR();
}

describe("createRefusalRecorder", () => {
  afterEach(() => vi.restoreAllMocks());

  const balance = xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({ contract: Address.fromString(TOKEN).toScAddress(), key: xdr.ScVal.scvSymbol("Balance"), durability: xdr.ContractDataDurability.persistent })
  );
  const nonceOf = (nonce: string) =>
    xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({
        contract: Address.fromString(VAULT).toScAddress(),
        key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: xdr.Int64.fromString(nonce) })),
        durability: xdr.ContractDataDurability.temporary,
      })
    );
  const recorder = () => createRefusalRecorder({ feePayerSecret: payer.secret(), rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK, submit: (job) => job() });

  const LIMITS = "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63";
  const answer = (value: xdr.ScVal, data = new SorobanDataBuilder()) => ({ _parsed: true, transactionData: data, minResourceFee: "100", result: { auth: [], retval: value }, events: [], latestLedger: 50 }) as never;
  const publicLimits = answer(nativeToScVal({ hidden: ["No"] }));

  function node(status: string, events: xdr.DiagnosticEvent[] = []) {
    const sent: Transaction[] = [];
    vi.spyOn(rpc.Server.prototype, "simulateTransaction").mockResolvedValue(publicLimits);
    vi.spyOn(rpc.Server.prototype, "getAccount").mockResolvedValue(new Account(payer.publicKey(), "7"));
    vi.spyOn(rpc.Server.prototype, "sendTransaction").mockImplementation(async (tx) => {
      sent.push(tx as Transaction);
      return { status: "PENDING", hash: Buffer.from(tx.hash()).toString("hex") } as never;
    });
    vi.spyOn(rpc.Server.prototype, "getTransaction").mockResolvedValue({ status, diagnosticEventsXdr: events } as never);
    return sent;
  }

  it("sends the refused payment with the footprint of one that passed plus its own nonce", async () => {
    const sent = node("FAILED", [errorEvent(VAULT, 13)]);
    const probe = vi.fn(async () => payment(1n, "11", [balance]));
    const r = recorder();
    const first = await r.record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr: await payment(9n, "22", []), probe });
    expect(first).toMatchObject({ errorCode: 13, txHash: Buffer.from(sent[0]!.hash()).toString("hex") });
    const data = (sent[0]!.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
    const keys = new SorobanDataBuilder(data).getReadWrite().map((k) => k.toXDR("base64"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(balance.toXDR("base64"));
    // The approval and the sub-account rule of this one payment are not in the other's footprint.
    const own = paymentOwnKeys({ vaultId: VAULT, agent: agent.publicKey(), asset: TOKEN, payTo: payer.publicKey(), amount: 9n });
    expect(new SorobanDataBuilder(data).getReadOnly().map((k) => k.toXDR("base64"))).toEqual(own.map((k) => k.toXDR("base64")));
    // The probe is only simulated; the next refusal of this vault needs none.
    await r.record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr: await payment(9n, "33", []), probe });
    expect(probe).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(2);
  });

  it("adds what the hidden limits contract reads, so that the vault can say why it refused", async () => {
    const sent = node("FAILED", [errorEvent(VAULT, 36)]);
    const shown = xdr.LedgerKey.contractData(
      new xdr.LedgerKeyContractData({ contract: Address.fromString(LIMITS).toScAddress(), key: xdr.ScVal.scvSymbol("Shown"), durability: xdr.ContractDataDurability.temporary })
    );
    const policy = xdr.ScVal.scvMap([
      new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("hidden"), val: xdr.ScVal.scvVec([xdr.ScVal.scvSymbol("Yes"), Address.fromString(LIMITS).toScVal(), xdr.ScVal.scvBytes(Buffer.alloc(32, 7))]) }),
    ]);
    vi.spyOn(rpc.Server.prototype, "simulateTransaction")
      .mockResolvedValueOnce(answer(policy))
      .mockResolvedValueOnce(answer(xdr.ScVal.scvVoid(), new SorobanDataBuilder().setReadOnly([shown]).setResources(500, 0, 0).setResourceFee(70)));
    const r = recorder();
    r.remember(VAULT, await payment(1n, "11", [balance]));
    expect(await r.record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr: await payment(9n, "88", []), probe: async () => null })).toMatchObject({ errorCode: 36 });
    const data = (sent[0]!.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
    expect(new SorobanDataBuilder(data).getReadOnly().map((k) => k.toXDR("base64"))).toContain(shown.toXDR("base64"));
    expect(data.resources.instructions).toBe(1500);
  });

  it("looks again after a transaction that ended without an answer of the vault", async () => {
    node("FAILED", []);
    const probe = vi.fn(async () => payment(1n, "12", [balance]));
    const r = recorder();
    r.remember(VAULT, await payment(1n, "11", [balance]));
    expect(await r.record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr: await payment(9n, "91", []), probe })).toMatchObject({ errorCode: null });
    expect(probe).not.toHaveBeenCalled();
    await r.record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr: await payment(9n, "92", []), probe });
    expect(probe).toHaveBeenCalledOnce();
  });

  it("lists the freeze code for a fleet vault, so that a frozen one can answer", async () => {
    const sent = node("FAILED", [errorEvent(VAULT, 100)]);
    const r = createRefusalRecorder({ feePayerSecret: payer.secret(), rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK, submit: (job) => job(), lockdownWasmHash: "ab".repeat(32) });
    r.remember(VAULT, await payment(1n, "11", [balance]));
    expect(await r.record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr: await payment(9n, "77", []), probe: async () => null })).toMatchObject({ errorCode: 100 });
    const data = (sent[0]!.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
    const codes = new SorobanDataBuilder(data).getReadOnly().filter((k) => k.type === "contractCode");
    expect(codes).toHaveLength(1);
  });

  it("names the authorization once when the refused payment is the one that passed a moment before", async () => {
    const sent = node("FAILED", [errorEvent(VAULT, 24)]);
    const transactionXdr = await payment(9n, "66", [balance, nonceOf("66")]);
    const r = recorder();
    r.remember(VAULT, transactionXdr);
    expect(await r.record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr, probe: async () => null })).toMatchObject({ errorCode: 24 });
    const data = (sent[0]!.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
    expect(new SorobanDataBuilder(data).getReadWrite().map((k) => k.toXDR("base64"))).toEqual([balance, nonceOf("66")].map((k) => k.toXDR("base64")));
  });

  it("shows the reason on the ledger when the owner stopped the agents in between", async () => {
    vi.spyOn(rpc.Server.prototype, "getHealth").mockResolvedValue({ latestLedger: 50 } as never);
    vi.spyOn(rpc.Server.prototype, "simulateTransaction").mockResolvedValue({ _parsed: true, error: "HostError: Error(Auth, InvalidAction)", events: [errorEvent(VAULT, 10)], latestLedger: 50 } as never);
    const wallet = (errorCode: number | null) =>
      createVaultWallet({
        agentSecret: agent.secret(), vaultId: VAULT, xlmSacId: TOKEN, rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK, supplier: payer.publicKey(),
        facilitator: createParsecX402Facilitator({ feePayerSecret: payer.secret(), rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK }),
        refusals: { remember: vi.fn(), record: async () => ({ txHash: "ab", explorerUrl: "x", ledger: 7, errorCode }) },
      });
    expect(await wallet(24).pay(payer.publicKey(), 5n)).toMatchObject({ status: "blocked", contractError: { code: 24, name: "FleetLockedDown" }, txHash: "ab" });
    expect(await wallet(10).pay(payer.publicKey(), 5n)).toMatchObject({ contractError: { code: 10, name: "RecipientNotAllowlisted" }, txHash: "ab" });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unproven = await wallet(null).pay(payer.publicKey(), 5n);
    expect(unproven).toMatchObject({ contractError: { code: 10 } });
    expect(unproven).not.toHaveProperty("txHash");
    expect(warn).toHaveBeenCalledOnce();
  });

  it("sends a transfer without a seller as the agent signed it, with the fee payer as its source", async () => {
    const sent = node("SUCCESS");
    const transaction = await payment(9n, "44", [balance]);
    const facilitator = createParsecX402Facilitator({ feePayerSecret: payer.secret(), rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK });
    const answer = await facilitator.sendTransfer({ payload: { transaction } } as never);
    expect(answer).toEqual({ status: "SUCCESS", hash: Buffer.from(sent[0]!.hash()).toString("hex") });
    const signed = TransactionBuilder.fromXDR(transaction, NETWORK) as Transaction;
    const operation = (tx: Transaction) => (tx.toEnvelope() as unknown as { v1: { tx: { operations: xdr.Operation[] } } }).v1.tx.operations[0]!.toXDR("base64");
    expect(operation(sent[0]!)).toBe(operation(signed));
    expect(sent[0]!.source).toBe(payer.publicKey());
  });

  it("reports nothing when the transaction did not fail or the vault allows no payment at all", async () => {
    node("SUCCESS");
    const transactionXdr = await payment(9n, "22", []);
    expect(await recorder().record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr, probe: async () => payment(1n, "11", [balance]) })).toBeNull();
    expect(await recorder().record({ vaultId: VAULT, agent: agent.publicKey(), transactionXdr, probe: async () => null })).toBeNull();
  });
});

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
  buildWithDelegatesEntry,
  nativeToScVal,
  rpc,
  xdr,
} from "@stellar/stellar-sdk";
import { createRefusalRecorder } from "../src/refusal.js";
import { readRefusal } from "../src/x402.js";

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const TOKEN = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const payer = Keypair.random();
const agent = Keypair.random();

/** What a node reports for a contract that raised `code`. */
const errorEvent = (contractId: string, code: number) =>
  new xdr.DiagnosticEvent({
    inSuccessfulContractCall: false,
    event: new xdr.ContractEvent({
      ext: xdr.ExtensionPoint.v0(),
      contractId: (Address.fromString(contractId).toScAddress() as unknown as { contractId: xdr.ContractId }).contractId,
      type: xdr.ContractEventType.diagnostic,
      body: xdr.ContractEventBody.v0(
        new xdr.ContractEventV0({ topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: xdr.ScVal.scvVoid() })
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

  it("answers nothing without a contract error", () => {
    expect(readRefusal([], VAULT)).toEqual({ vaultErrorCode: null, tokenError: null });
    expect(readRefusal(undefined, VAULT)).toEqual({ vaultErrorCode: null, tokenError: null });
  });
});

/** A vault payment signed by its delegate, with the footprint a passing simulation returns. */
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
  const entry = buildWithDelegatesEntry({ entry: unsigned, validUntilLedgerSeq: 100, delegates: [{ address: agent.publicKey() }] });
  const auth = [await authorizeEntry(entry, agent, 100, NETWORK, agent.publicKey())];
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
  const recorder = () => createRefusalRecorder({ feePayerSecret: payer.secret(), rpcUrl: "https://rpc.invalid", networkPassphrase: NETWORK, submit: (job) => job() });

  function node(status: string, events: xdr.DiagnosticEvent[] = []) {
    const sent: Transaction[] = [];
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
    const first = await r.record({ vaultId: VAULT, transactionXdr: await payment(9n, "22", []), probe });
    expect(first).toMatchObject({ errorCode: 13, txHash: Buffer.from(sent[0]!.hash()).toString("hex") });
    const data = (sent[0]!.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
    const keys = new SorobanDataBuilder(data).getReadWrite().map((k) => k.toXDR("base64"));
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(balance.toXDR("base64"));
    // The probe is only simulated; the next refusal of this vault needs none.
    await r.record({ vaultId: VAULT, transactionXdr: await payment(9n, "33", []), probe });
    expect(probe).toHaveBeenCalledOnce();
    expect(sent).toHaveLength(2);
  });

  it("reports nothing when the transaction did not fail or the vault allows no payment at all", async () => {
    node("SUCCESS");
    const transactionXdr = await payment(9n, "22", []);
    expect(await recorder().record({ vaultId: VAULT, transactionXdr, probe: async () => payment(1n, "11", [balance]) })).toBeNull();
    expect(await recorder().record({ vaultId: VAULT, transactionXdr, probe: async () => null })).toBeNull();
  });
});

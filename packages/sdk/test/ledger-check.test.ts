import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Address, StrKey, nativeToScVal, type rpc, xdr } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Expected, type LedgerTransaction, type RecordedRun, checkClaims, checkCode, compareWithLedger, horizonReader, ledgerClaims } from "../src/ledger-check.js";

const recorded = JSON.parse(fs.readFileSync(path.resolve(import.meta.dirname, "../../../deployments/testnet.json"), "utf8")) as RecordedRun;
const SAC = recorded.contracts.xlmSacId;
const WALLET = recorded.contracts.treasuryVaults[0]!;
const SHOP = recorded.proofs.x402AgentPayment.payTo;
const HASH = "ab".repeat(32);

const horizonOperation = (over: Record<string, unknown> = {}) => ({
  type: "invoke_host_function",
  function: "HostFunctionTypeHostFunctionTypeInvokeContract",
  parameters: [Address.fromString(SAC).toScVal(), nativeToScVal("transfer", { type: "symbol" }), Address.fromString(WALLET).toScVal()].map((v) => ({ value: v.toXDR("base64") })),
  asset_balance_changes: [{ type: "transfer", from: WALLET, to: SHOP, amount: "0.0500000", asset_type: "native" }],
  transaction: { successful: true, ledger: 50, source_account: SHOP },
  ...over,
});
const page = (op: unknown) => Response.json({ _embedded: { records: op ? [op] : [] } });
const tx: LedgerTransaction = {
  succeeded: true,
  ledger: 50,
  sender: SHOP,
  call: { contract: SAC, fn: "transfer", firstArg: WALLET },
  transfers: [{ from: WALLET, to: SHOP, stroops: "500000", asset: "XLM" }],
};

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("Horizon reader", () => {
  const read = horizonReader("https://horizon.test");

  it("decodes the call and the money that moved", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(page(horizonOperation())));
    expect(await read(HASH)).toEqual(tx);
  });

  it("reads issued assets and classic payments", async () => {
    const usdc = { type: "transfer", from: WALLET, to: SHOP, amount: "12.0010000", asset_type: "credit_alphanum4", asset_code: "USDC" };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(page(horizonOperation({ asset_balance_changes: [usdc] }))).mockResolvedValueOnce(page({ type: "payment", transaction: { successful: true, ledger: 8, source_account: SHOP } })));
    expect((await read(HASH)).transfers).toEqual([{ from: WALLET, to: SHOP, stroops: "120010000", asset: "USDC" }]);
    expect(await read(HASH)).toMatchObject({ call: null, transfers: [] });
  });

  it("retries an outage, but not a hash that does not exist", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn().mockRejectedValueOnce(new TypeError("fetch failed")).mockResolvedValueOnce(new Response("", { status: 503 })).mockResolvedValueOnce(page(horizonOperation()));
    vi.stubGlobal("fetch", fetchMock);
    const answer = read(HASH);
    await vi.runAllTimersAsync();
    expect((await answer).ledger).toBe(50);
    fetchMock.mockResolvedValue(new Response("{}", { status: 404 }));
    await expect(read(HASH)).rejects.toThrow("not on the ledger");
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});

describe("comparison with the ledger", () => {
  const expected: Expected = { succeeded: true, fn: "transfer", contract: SAC, payer: WALLET, sender: SHOP, moves: { from: WALLET, to: SHOP, stroops: "500000", asset: "XLM" }, notBefore: 50, notAfter: 50 };

  it("finds nothing wrong with the transaction as described", () => {
    expect(compareWithLedger(expected, tx)).toEqual([]);
  });

  it.each([
    ["a payment that failed", { succeeded: false }, /it failed/],
    ["another function", { call: { ...tx.call!, fn: "approve" } }, /called approve, not transfer/],
    ["another contract", { call: { ...tx.call!, contract: WALLET } }, /it called contract/],
    ["another payer", { call: { ...tx.call!, firstArg: SHOP } }, /the payer is/],
    ["another sender", { sender: WALLET }, /it was sent by/],
    ["a transaction before the order", { ledger: 49 }, /before 50/],
    ["a transaction after the order", { ledger: 51 }, /after 50/],
    ["another amount", { transfers: [{ ...tx.transfers[0]!, stroops: "500001" }] }, /does not move 0.05 XLM/],
    ["no contract call at all", { call: null }, /called no contract/],
  ])("notices %s", (_what, over, message) => {
    expect(compareWithLedger(expected, { ...tx, ...over }).join("; ")).toMatch(message);
  });

  it("notices a payment that should have been refused and went through", () => {
    expect(compareWithLedger({ succeeded: false, fn: "transfer" }, tx)).toEqual(["it went through"]);
  });
});

describe("the recorded claims", () => {
  const claims = ledgerClaims(recorded);

  it("cover every proof in the repository, each transaction once", () => {
    const hashes = claims.map((c) => c.txHash);
    for (const [name, proof] of Object.entries(recorded.proofs)) expect(hashes, name).toContain(proof.txHash);
    expect(new Set(hashes).size).toBe(hashes.length);
    for (const h of hashes) expect(h).toMatch(/^[0-9a-f]{64}$/);
  });

  it("expect the refusals to be failed transactions after the order", () => {
    const refused = claims.filter((c) => !c.expected.succeeded);
    expect(refused).toHaveLength(24);
    expect(refused.filter((c) => c.expected.notBefore === recorded.proofs.killSwitch.ledger)).toHaveLength(3);
  });

  it("tell a wrong claim from a server that does not answer", async () => {
    const seen: string[] = [];
    const answers = [async () => tx, async () => ({ ...tx, succeeded: false }), async () => Promise.reject(new Error("not on the ledger")), async () => Promise.reject(new TypeError("Horizon answered HTTP 503"))];
    const four = answers.map((_, i) => ({ group: "g", text: `claim ${i}`, txHash: String(i), expected: { succeeded: true, fn: "transfer" } }));
    const results = await checkClaims(async (h) => answers[Number(h)]!(), four, (r) => seen.push(r.claim.text));
    expect(results.map((r) => r.status)).toEqual(["confirmed", "wrong", "wrong", "unanswered"]);
    expect(seen).toHaveLength(4);
  });
});

describe("code check", () => {
  const { contracts: c, proofs: p } = recorded;
  const oz = p.killSwitch.openZeppelinAccount;
  const byCard = p.stopCard.openZeppelinAccount;
  const inDollars = p.usdPolicy;
  const names = Object.keys(recorded.wasmHashes) as (keyof RecordedRun["wasmHashes"])[];
  const wasm = Object.fromEntries(names.map((n, i) => [n, Buffer.from([0, 97, 115, 109, i])])) as Record<keyof RecordedRun["wasmHashes"], Buffer>;
  const run: RecordedRun = { ...recorded, wasmHashes: Object.fromEntries(names.map((n) => [n, createHash("sha256").update(wasm[n]).digest("hex")])) as RecordedRun["wasmHashes"] };
  const w = run.wasmHashes;

  const wasmExecutable = (hash: string) => xdr.ContractExecutable.contractExecutableWasm(Buffer.from(hash, "hex"));
  const fleetExecutable = (owner: string) => xdr.ContractExecutable.contractExecutableExternalRef(new xdr.ContractExecutableExternalRef({ executableOwner: Address.fromString(owner).toScAddress(), tag: "parsec-fleet-v1" }));
  const executables = (): Map<string, xdr.ContractExecutable> =>
    new Map([
      [c.fleetManagerId, wasmExecutable(w.fleetManager)],
      [p.killSwitch.killSwitchId, wasmExecutable(w.killSwitch)],
      [c.priceGuardId, wasmExecutable(w.priceGuard)],
      [c.redstoneAdapterId, wasmExecutable(w.redstoneAdapter)],
      [c.chainlinkAdapterId, wasmExecutable(w.chainlinkAdapter)],
      [c.hiddenLimitsId, wasmExecutable(w.hiddenLimits)],
      [c.usdPolicyId, wasmExecutable(w.usdPolicy)],
      [p.existingAccount.account, wasmExecutable(w.smartAccount)],
      [c.smartAccountVerifierId, wasmExecutable(w.smartAccountVerifier)],
      [c.x402VaultId, wasmExecutable(w.treasury)],
      [c.drillStopCardId, wasmExecutable(w.stopCard)],
      [inDollars.account, wasmExecutable(inDollars.source.sha256["multisig_account_example.wasm"]!)],
      [c.channelId, wasmExecutable(w.channel)],
      [c.batchId, wasmExecutable(w.batch)],
      [c.stopCardId, wasmExecutable(w.stopCard)],
      [byCard.contractId, wasmExecutable(byCard.source.sha256["multisig_account_example.wasm"]!)],
      [oz.contractId, wasmExecutable(oz.source.sha256["multisig_account_example.wasm"]!)],
      ...c.fleetVaults.map((id) => [id, fleetExecutable(c.fleetManagerId)] as const),
    ]);
  /** A ledger that holds the given code and instances. */
  const ledger = (code: Record<string, Uint8Array>, instances: Map<string, xdr.ContractExecutable>) =>
    ({
      getLedgerEntries: async (...keys: xdr.LedgerKey[]) => ({
        entries: keys.flatMap((key) => {
          if (key.type === "contractCode") {
            const hash = Buffer.from(key.contractCode.hash.value);
            const bytes = code[hash.toString("hex")];
            return bytes ? [{ val: { type: "contractCode", contractCode: { hash: key.contractCode.hash, code: bytes } } }] : [];
          }
          if (key.type !== "contractData" || key.contractData.contract.type !== "scAddressTypeContract") return [];
          const executable = instances.get(StrKey.encodeContract(Buffer.from(key.contractData.contract.contractId.value)));
          return executable ? [{ val: { type: "contractData", contractData: { contract: key.contractData.contract, val: { type: "scvContractInstance", instance: { executable } } } } }] : [];
        }),
      }),
    }) as unknown as Pick<rpc.Server, "getLedgerEntries">;
  const code = () => Object.fromEntries(names.map((n) => [w[n], wasm[n] as Uint8Array]));
  const failed = async (server: ReturnType<typeof ledger>) => (await checkCode(server, run)).filter((r) => !r.ok).map((r) => r.name);

  it("confirms the recorded code, the fleet and the OpenZeppelin account", async () => {
    const results = await checkCode(ledger(code(), executables()), run);
    expect(results.filter((r) => !r.ok)).toEqual([]);
    expect(results.find((r) => r.name === "Fleet")!.detail).toBe("101 of 101 wallets take their code from the fleet manager");
  });

  it("notices changed code and code that is gone", async () => {
    expect(await failed(ledger({ ...code(), [w.treasury]: Buffer.from("other") }, executables()))).toEqual(["Wallet"]);
    const { [w.lockdown]: _gone, ...rest } = code();
    expect(await failed(ledger(rest, executables()))).toEqual(["Wallet while stopped"]);
  });

  it("notices a contract that runs other code and a wallet outside the fleet", async () => {
    expect(await failed(ledger(code(), executables().set(c.batchId, wasmExecutable(w.channel)).set(c.fleetVaults[3]!, fleetExecutable(c.channelId)).set(oz.contractId, wasmExecutable(w.channel))))).toEqual(["Batch payments", "Fleet", "OpenZeppelin account 1"]);
  });
});

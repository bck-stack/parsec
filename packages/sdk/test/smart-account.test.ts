import { Address, Keypair, Networks, hash, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  type AccountSigner,
  accountCallToSign,
  accountRule,
  addPolicyCall,
  addRuleCall,
  bytesToHex,
  isOpenRule,
  readAccountRefusal,
  readAccountRules,
  readRuleLimits,
  sameSigner,
  signerScVal,
  transferCall,
} from "../src/index.js";

const ACCOUNT = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const VERIFIER = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const USD_POLICY = "CAN7XPJ5B72K6MN6I6QZL64CF3QLL4IKCBUUBBHRLYPYA4XGQQHFTDYL";
const [owner, agent] = [Keypair.random(), Keypair.random()];
const keyOf = (k: Keypair): AccountSigner => ({ kind: "key", verifier: VERIFIER, publicKeyHex: bytesToHex(new Uint8Array(k.rawPublicKey())) });
const walletOf = (k: Keypair): AccountSigner => ({ kind: "address", address: k.publicKey() });
const pay = transferCall(VERIFIER, ACCOUNT, owner.publicKey(), 5n);
const planned = (signers: AccountSigner[], inner = [] as (typeof pay)[]) => accountCallToSign({ networkPassphrase: Networks.TESTNET, accountId: ACCOUNT, ruleId: 1, signers, call: pay, inner, validUntilLedger: 99 });

const ruleVal = (id: number, over: { policies?: string[]; type?: xdr.ScVal[]; until?: number } = {}) =>
  xdr.ScVal.scvMap(
    Object.entries({
      context_type: xdr.ScVal.scvVec(over.type ?? [xdr.ScVal.scvSymbol("Default")]),
      id: xdr.ScVal.scvU32(id),
      name: xdr.ScVal.scvString("agent"),
      policies: xdr.ScVal.scvVec((over.policies ?? []).map((p) => Address.fromString(p).toScVal())),
      signers: xdr.ScVal.scvVec([signerScVal(keyOf(agent)), signerScVal(walletOf(owner))]),
      valid_until: over.until ? xdr.ScVal.scvU32(over.until) : xdr.ScVal.scvVoid(),
    }).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val }))
  );

describe("a call that somebody else's smart account makes", () => {
  it("asks a raw key for the digest over the account, the rule and the host's payload", () => {
    const asked = planned([keyOf(agent)], [pay]);
    expect(asked.requests).toHaveLength(1);
    expect(asked.requests[0]).toMatchObject({ walletPreimageXdr: null });
    const [entry, ...more] = asked.signed([new Uint8Array(64).fill(7)]);
    expect(more).toEqual([]);
    const { signature, nonce, signatureExpirationLedger } = (entry!.credentials as unknown as { address: { signature: xdr.ScVal; nonce: xdr.Int64; signatureExpirationLedger: number } }).address;
    const payload = hash(
      xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
        new xdr.HashIdPreimageSorobanAuthorization({ networkId: hash(Buffer.from(Networks.TESTNET)), nonce, signatureExpirationLedger, invocation: entry!.rootInvocation })
      ).toXDR()
    );
    const rules = xdr.ScVal.scvVec([xdr.ScVal.scvU32(1), xdr.ScVal.scvU32(1)]);
    const statement = xdr.ScVal.scvMap(
      ([["account", Address.fromString(ACCOUNT).toScVal()], ["context_rule_ids", rules], ["signature_payload", xdr.ScVal.scvBytes(payload)]] as const).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val }))
    );
    expect(bytesToHex(asked.requests[0]!.digest)).toBe(bytesToHex(new Uint8Array(hash(statement.toXDR()))));
    expect((scValToNative(signature) as { context_rule_ids: number[] }).context_rule_ids).toEqual([1, 1]);
  });

  it("asks a wallet for an authorization of its own, over the same statement", () => {
    const asked = planned([walletOf(owner)]);
    const { walletPreimageXdr, digest } = asked.requests[0]!;
    const preimage = Buffer.from(walletPreimageXdr!, "base64");
    expect(bytesToHex(new Uint8Array(hash(preimage)))).toBe(bytesToHex(digest));
    const entries = asked.signed([new Uint8Array(owner.sign(hash(preimage)))]);
    expect(entries).toHaveLength(2);
    const { rootInvocation } = entries[1]!;
    const fn = rootInvocation.function as unknown as { contractFn: { contractAddress: xdr.ScAddress; functionName: unknown } };
    expect(Address.fromScAddress(fn.contractFn.contractAddress).toString()).toBe(ACCOUNT);
    expect(String(fn.contractFn.functionName)).toBe("__check_auth");
  });

  it("puts several signers in the order of the host, whatever order they came in", () => {
    const orders = [[keyOf(agent), walletOf(owner), keyOf(owner)], [keyOf(owner), keyOf(agent), walletOf(owner)]].map((s) => planned(s).requests.map((r) => JSON.stringify(r.signer)));
    expect(orders[0]).toEqual(orders[1]);
    expect(orders[0]![0]).toBe(JSON.stringify(walletOf(owner)));
    expect(() => planned([keyOf(agent)]).signed([])).toThrow("Expected 1");
    expect([sameSigner(keyOf(agent), keyOf(agent)), sameSigner(keyOf(agent), keyOf(owner)), sameSigner(walletOf(owner), keyOf(owner))]).toEqual([true, false, false]);
  });
});

describe("the rules of an account", () => {
  it("are read with who signs, what for and until when", () => {
    expect(accountRule(ruleVal(1))).toEqual({ id: 1, name: "agent", scope: "anything", onlyContract: null, signers: [keyOf(agent), walletOf(owner)], policies: [], validUntil: null });
    const one = accountRule(ruleVal(2, { type: [xdr.ScVal.scvSymbol("CallContract"), Address.fromString(VERIFIER).toScVal()], policies: [USD_POLICY], until: 50 }));
    expect(one).toMatchObject({ scope: "one_contract", onlyContract: VERIFIER, policies: [USD_POLICY], validUntil: 50 });
    expect([isOpenRule(accountRule(ruleVal(1))), isOpenRule(one), isOpenRule(accountRule(ruleVal(1, { until: 50 })), 51)]).toEqual([true, false, false]);
  });

  it("are found past numbers that were removed, and are null for another kind of contract", async () => {
    const there = new Map([[0, ruleVal(0)], [6, ruleVal(6)]]);
    const client = {
      readContractView: vi.fn(async () => 2),
      readContractViewRaw: vi.fn(async (_c: string, _m: string, args: xdr.ScVal[] = []) => {
        const found = there.get(Number(scValToNative(args[0]!)));
        if (!found) throw new Error("#3000");
        return found;
      }),
    };
    expect((await readAccountRules(client as never, ACCOUNT))!.map((r) => r.rule.id)).toEqual([0, 6]);
    client.readContractView.mockRejectedValue(new Error("no such function"));
    await expect(readAccountRules(client as never, ACCOUNT)).resolves.toBeNull();
  });

  it("show their dollar limits, or that these are hidden", async () => {
    const open = { limits: ["Open", { per_payment_usd_e7: 5_000_000n, per_day_usd_e7: 50_000_000n, recipients: [ACCOUNT] }] };
    const client = (terms: unknown) => ({ readContractView: async (_c: string, method: string) => (method === "get_terms" ? terms : 1_000_000n) }) as never;
    await expect(readRuleLimits(client(open), USD_POLICY, ACCOUNT, 1)).resolves.toEqual({ perPaymentUsd: 0.5, perDayUsd: 5, spentTodayUsd: 0.1, payees: [ACCOUNT] });
    await expect(readRuleLimits(client({ limits: ["Hidden", ACCOUNT, new Uint8Array(32)] }), USD_POLICY, ACCOUNT, 1)).resolves.toMatchObject({ payees: null });
    await expect(readRuleLimits(client(null), USD_POLICY, ACCOUNT, 1)).resolves.toBeNull();
  });
});

describe("orders to an account", () => {
  it("attach policies in the order of the host", () => {
    const params = xdr.ScVal.scvVoid();
    const policies = (list: string[]) => Object.keys(scValToNative(addRuleCall(ACCOUNT, { name: "a", signers: [keyOf(agent)], policies: list.map((c) => [c, params] as const) }).args[4]!) as object);
    expect(policies([USD_POLICY, VERIFIER])).toEqual(policies([VERIFIER, USD_POLICY]));
    expect(addPolicyCall(ACCOUNT, 1, [USD_POLICY, params])).toMatchObject({ contract: ACCOUNT, method: "add_policy" });
  });

  it("name the policy that refused, before the account that passed it on", () => {
    const event = (id: string, code: number) => ({
      event: { contractId: { value: Address.fromString(id).toBuffer() }, body: { value: { topics: [xdr.ScVal.scvSymbol("error"), xdr.ScVal.scvError(xdr.ScError.sceContract(code))], data: xdr.ScVal.scvString("escalating") } } },
    });
    const known = { accountId: ACCOUNT, usdPolicyId: USD_POLICY };
    expect(readAccountRefusal([event(USD_POLICY, 7), event(ACCOUNT, 7)], known)).toEqual({ by: USD_POLICY, code: 7, qualifiedName: "UsdPolicyError::RecipientNotAllowed" });
    expect(readAccountRefusal([event(ACCOUNT, 3016)], known)).toMatchObject({ qualifiedName: "SmartAccountError::UnauthorizedSigner" });
    expect(readAccountRefusal([event(VERIFIER, 1)], known)).toBeNull();
  });
});

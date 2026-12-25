import { describe, expect, it } from "vitest";
import { Account, Address, MuxedAccount, hash, scValToNative } from "@stellar/stellar-sdk";
import {
  type VaultAction,
  buildAgentPolicyScVal,
  buildLeakReportMessage,
  buildOpeningOrders,
  buildPqActionMessage,
  buildSwitchAction,
  buildVaultAction,
  bytesToHex,
  parsePayee,
  payeeOrders,
  withPayee,
} from "../src/index.js";

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYEE = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const policy = { agent: PAYEE, dailyUsdCapE7: 1_000_000n, perTxUsdCapE7: 500_000n, minIntervalSecs: 0n, allowlist: [PAYEE], expiresAt: 1_800_000_000n, revoked: false };
const build = (action: VaultAction, nonce = 2n) => buildVaultAction({ networkPassphrase: NETWORK, contractId: VAULT, nonce, action });
const muxed = (id: bigint) => new MuxedAccount(new Account(PAYEE, "0"), id.toString()).accountId();
const VECTORS = [
  "1424449e400719f879c9036eb92fd2b706854666a493dd667196676be5b85c32",
  "a3dc0bcbe756b7dac6c2bb78c3ccff54f6036252f00363b6f9f29944405ec5de",
  "b40711a88c7039756fb8a73827eabe2c0fe5a0346ca7e0a104adc0fc764f528d",
];
const SWITCH_VECTORS = [
  "bacc4c38a4e0d6ba62f926e4a1ce093a88766cf42219e54ccd81953a869ceae0",
  "794772fdd3d56691448ce446a5589a6ec2c961de18e03b0da23c2a0b4b1620f1",
  "dde84d9810ec66952b280f99a7a49bdbab0f690bc6d080a831a97f2366accb13",
  "f9fd76bc380638cadb86809ef587895a05601a1d35ef83d9e53e35040b31501c",
  "cd2662154e6d76b2b2b92e70c0cac3ccf534f9b74eb5b89819ec509083d00a50",
  "aa6a3edabfab8db789b528dd2f3f163659d4f9ccea11388f53bc8c99ccf9c895",
  "8733e84a287d60f7460fe5ecdcc102aa3486fb24f386db04c1a0f66f9b6d0557",
];
const sha = (s: string) => new Uint8Array(hash(Buffer.from(s)));

describe("buildVaultAction", () => {
  it("signs the freeze and unfreeze payloads the contract hashes", () => {
    for (const [type, method, actionTag, text] of [
      ["freeze", "pq_activate_lockdown", "lockdown", "LOCKDOWN_ON"],
      ["unfreeze", "pq_lift_lockdown", "unlock", "LOCKDOWN_OFF"],
    ] as const) {
      const call = build({ type });
      expect(call.method).toBe(method);
      expect(call.args).toEqual([]);
      expect(call.message).toEqual(buildPqActionMessage({ networkPassphrase: NETWORK, contractId: VAULT, nonce: 2n, actionTag, payloadHash: sha(text) }));
    }
  });

  it("signs new limits over the hash of the whole policy", () => {
    const call = build({ type: "set_limits", policy }, 0n);
    const payloadHash = new Uint8Array(hash(buildAgentPolicyScVal(policy).toXDR()));
    expect(call.method).toBe("pq_set_agent_policy");
    expect(call.message).toEqual(buildPqActionMessage({ networkPassphrase: NETWORK, contractId: VAULT, nonce: 0n, actionTag: "set_agent", payloadHash }));
  });

  it("opens a wallet with one order per nonce, in the order the contract expects", () => {
    const tokens = [{ tokenId: XLM_SAC, symbol: "XLM" }, { tokenId: VAULT, symbol: "USDC" }];
    const calls = buildOpeningOrders({ networkPassphrase: NETWORK, contractId: VAULT, policy, tokens, reconciler: PAYEE });
    expect(calls.map((c) => c.method)).toEqual(["pq_set_agent_policy", "pq_register_token", "pq_register_token", "pq_set_reconciler", "pq_share_budget"]);
    expect(calls[2]).toEqual(build({ type: "register_token", tokenId: VAULT, symbol: "USDC" }, 2n));
  });

  /** The same three payloads are hashed in contracts/parsec-treasury/tests (`test_owner_orders_match_sdk_vectors`). */
  it("hashes the payloads of the newer orders like the contract", () => {
    const payload = (a: VaultAction) => bytesToHex(build(a).message.slice(-32));
    expect([
      payload({ type: "approve_payment", payment: { agent: PAYEE, tokenId: XLM_SAC, to: muxed(77n), amountStroops: 10_000_000n, validUntil: 1_800_000_000n } }),
      payload({ type: "set_payee_ids", agent: PAYEE, payee: XLM_SAC, ids: [1n, 77n] }),
      payload({ type: "follow_switch", killSwitch: null }),
    ]).toEqual(VECTORS);
  });

  it("turns a kill switch with two different signatures", () => {
    const at = { networkPassphrase: NETWORK, contractId: VAULT, nonce: 0n };
    const stop = buildSwitchAction({ ...at, action: { type: "freeze_all" } });
    const go = buildSwitchAction({ ...at, action: { type: "resume_all" } });
    expect([stop.method, go.method]).toEqual(["pq_freeze_all", "pq_resume_all"]);
    expect(stop.message).toEqual(buildPqActionMessage({ ...at, actionTag: "freeze_all", payloadHash: sha("FREEZE_ALL") }));
    expect(go.message).toEqual(buildPqActionMessage({ ...at, actionTag: "resume_all", payloadHash: new Uint8Array(hash(Buffer.concat([Buffer.from("RESUME_ALL"), Buffer.from([0, 0, 0, 1])]))) }));
  });

  /** Hashed again in contracts/parsec-kill-switch/tests (`switch_orders_match_sdk_vectors`). */
  it("hashes the orders about cards, the shared cap and leaked keys like the contracts", () => {
    const at = { networkPassphrase: NETWORK, contractId: VAULT, nonce: 0n };
    const card = "ab".repeat(32);
    const payload = (m: Uint8Array) => bytesToHex(m.slice(-32));
    expect([
      payload(buildSwitchAction({ ...at, action: { type: "resume_all", newCardHashHex: card } }).message),
      payload(buildSwitchAction({ ...at, action: { type: "set_card", card: { contractId: XLM_SAC, hashHex: card } } }).message),
      payload(buildSwitchAction({ ...at, action: { type: "set_shared_cap", capUsdE7: 50_000_000n, wallets: [VAULT, XLM_SAC] } }).message),
      payload(buildSwitchAction({ ...at, action: { type: "set_shared_cap", capUsdE7: null, wallets: [] } }).message),
      payload(build({ type: "share_budget", shares: true }).message),
      payload(build({ type: "leak_reward", agent: PAYEE, tokenId: XLM_SAC, amountStroops: 50_000_000n }).message),
      bytesToHex(new Uint8Array(hash(Buffer.from(buildLeakReportMessage({ networkPassphrase: NETWORK, contractId: VAULT, finder: PAYEE }))))),
    ]).toEqual(SWITCH_VECTORS);
  });

  it("puts recipient, token, bucket and amount of a withdrawal into the call", () => {
    const call = build({ type: "withdraw", to: PAYEE, tokenId: XLM_SAC, bucket: "ColdPq", amountStroops: 70_000_000n });
    expect(call.method).toBe("pq_withdraw");
    expect(call.args.map((a) => scValToNative(a))).toEqual([PAYEE, XLM_SAC, 0, 70_000_000n]);
    expect(Address.fromScVal(call.args[0]!).toString()).toBe(PAYEE);
  });

  it("changes the signed bytes with the nonce and with every argument", () => {
    const withdraw = { type: "withdraw", to: PAYEE, tokenId: XLM_SAC, bucket: "ColdPq", amountStroops: 1n } as const;
    const messages = [
      build(withdraw),
      build(withdraw, 3n),
      build({ ...withdraw, amountStroops: 2n }),
      build({ ...withdraw, to: VAULT }),
      build({ ...withdraw, bucket: "AgentHot" }),
    ].map((c) => Buffer.from(c.message).toString("hex"));
    expect(new Set(messages).size).toBe(messages.length);
  });
});

describe("approved payees", () => {
  it("reads the account and the id out of an M... address", () => {
    expect(parsePayee(muxed(77n))).toEqual({ address: PAYEE, id: 77n });
    expect(parsePayee(PAYEE)).toEqual({ address: PAYEE, id: null });
    expect(() => parsePayee("GABC")).toThrow(/not a G/);
  });

  it("opens an address plainly or only for the named sub-accounts, never both", () => {
    expect(payeeOrders(VAULT, [muxed(1n), muxed(77n), XLM_SAC])).toEqual({
      allowlist: [XLM_SAC, PAYEE],
      orders: [{ type: "set_payee_ids", agent: VAULT, payee: PAYEE, ids: [1n, 77n] }],
    });
    expect(() => payeeOrders(VAULT, [muxed(1n), PAYEE])).toThrow(/one way or the other/);
    expect(withPayee([XLM_SAC, PAYEE], muxed(1n))).toEqual([XLM_SAC, muxed(1n)]);
    expect(withPayee([muxed(1n)], muxed(77n))).toEqual([muxed(1n), muxed(77n)]);
    expect(withPayee([muxed(1n), XLM_SAC, muxed(77n)], PAYEE)).toEqual([XLM_SAC, PAYEE]);
    expect(withPayee([PAYEE], PAYEE)).toEqual([PAYEE]);
  });
});

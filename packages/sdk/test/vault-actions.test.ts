import { describe, expect, it } from "vitest";
import { Address, hash, scValToNative } from "@stellar/stellar-sdk";
import { type VaultAction, buildCustomVaultGovernanceMessages, buildPqActionMessage, buildVaultAction } from "../src/index.js";

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYEE = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const policy = { agent: PAYEE, dailyUsdCapE7: 1_000_000n, perTxUsdCapE7: 500_000n, minIntervalSecs: 0n, allowlist: [PAYEE], expiresAt: 1_800_000_000n, revoked: false };
const build = (action: VaultAction, nonce = 2n) => buildVaultAction({ networkPassphrase: NETWORK, contractId: VAULT, nonce, action });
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

  it("signs new limits exactly like the policy of a new vault", () => {
    const { setAgentMessage } = buildCustomVaultGovernanceMessages({ networkPassphrase: NETWORK, contractId: VAULT, policy, xlmSacId: XLM_SAC });
    const call = build({ type: "set_limits", policy }, 0n);
    expect(call.method).toBe("pq_set_agent_policy");
    expect(call.message).toEqual(setAgentMessage);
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

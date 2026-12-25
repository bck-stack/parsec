import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { hash } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  ALARM_SENTENCE,
  type FleetAction,
  NOBODYS_ED25519,
  NOBODYS_P256,
  alarmTermsScVal,
  agentPolicyToCliJson,
  buildAgentPolicyScVal,
  buildAlarmMessage,
  buildFleetAction,
  buildSwitchAction,
  bytesToHex,
  cardPolicyParams,
  encodeSubAccountAddress,
  hiddenLimitsInputs,
  hiddenLimitsRoot,
  newLimitsSalt,
  usdTermsScVal,
} from "../src/index.js";

const NETWORK = "Test SDF Network ; September 2015";
const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const PAYEE = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const AB = "ab".repeat(32);
const sha = (b: Uint8Array | Buffer) => bytesToHex(new Uint8Array(hash(Buffer.from(b))));

/** The same values stand in `switch_tests.rs` and `usd_tests.rs`, made by the contracts' own types. */
const VECTORS = {
  hiddenPolicy: "af1d4f3c69c76564e2a07e2ed5d4f762b6c6ed57d74641028da46c58de09e141",
  cardTerms: "552b2886623a41b16702f99416857c9b07b4526fc4f53796a138b70ae144f66d",
  alarmTerms: "790ef84603e77ba4f0be5b49053fc082356b7c8358aab086596ef49ca0bbc143",
  alarmMessage: "47c831f487c8b02e8495a1b5ac25d25dc3c68545bb89d5ebdd1341c4471acf57",
  removeWallets: "e5112a03105933d45e8ae18a737859aae36913adaced38ba558ed8851942872e",
  openTerms: "08e36817ead41e3db33f3def5fe1ef246060c64026fad2f5c9386cd161012f4d",
  hiddenTerms: "2a816aeaad2d2823ec68fa8d84ae9bcdb323e2f9d8be5e43b8965b7b3d74e94a",
};

const policy = { agent: PAYEE, dailyUsdCapE7: 0n, perTxUsdCapE7: 0n, minIntervalSecs: 0n, allowlist: [], expiresAt: 1_800_000_000n, revoked: false, keySigns: true, hidden: { contractId: VAULT, rootHex: AB } };
const tokens = [
  { tokenId: XLM, symbol: "XLM" },
  { tokenId: VAULT, symbol: "USDC" },
];

describe("what the contracts read", () => {
  it("is written the way their own types write it", () => {
    const args = (a: { args: { toXDR(): Uint8Array }[] }) => a.args[0]!.toXDR();
    expect({
      hiddenPolicy: sha(buildAgentPolicyScVal(policy).toXDR()),
      cardTerms: sha(cardPolicyParams(AB, 2).toXDR()),
      alarmTerms: sha(alarmTermsScVal({ ed25519Hex: NOBODYS_ED25519, p256Hex: NOBODYS_P256, drillLedgers: 120 }).toXDR()),
      alarmMessage: sha(buildAlarmMessage({ networkPassphrase: NETWORK, contractId: VAULT, finder: PAYEE })),
      removeWallets: sha(args(buildSwitchAction({ networkPassphrase: NETWORK, contractId: XLM, nonce: 1n, action: { type: "remove_wallets", wallets: [VAULT, XLM] } }))),
      openTerms: sha(usdTermsScVal({ priceGuard: VAULT, tokens, limits: { recipients: [PAYEE, encodeSubAccountAddress(VAULT, 9n)], perPaymentUsdE7: 5n, perDayUsdE7: 12n }, swapRouter: XLM, maxSwapLossBps: 100, minSigners: 2 }).toXDR()),
      hiddenTerms: sha(usdTermsScVal({ priceGuard: VAULT, tokens, limits: { hiddenLimits: XLM, rootHex: AB } }).toXDR()),
    }).toEqual(VECTORS);
  });

  it("gives every order of a fleet a message of its own", () => {
    const actions: FleetAction[] = [
      { type: "lock" },
      { type: "restore" },
      { type: "rotate_guardian", alg: "ml-dsa-65", pkHashHex: AB },
      { type: "propose_lockdown_code", wasmHashHex: AB },
      { type: "set_alarm", alarm: VAULT },
      { type: "set_alarm", alarm: null },
    ];
    const messages = actions.map((action) => bytesToHex(buildFleetAction({ networkPassphrase: NETWORK, contractId: VAULT, nonce: 3n, action }).message));
    expect(new Set(messages).size).toBe(actions.length);
  });

  it("shows a hidden policy to the command line as well", () => {
    expect(agentPolicyToCliJson(policy).hidden).toEqual({ Yes: [VAULT, AB] });
    expect(agentPolicyToCliJson({ ...policy, hidden: null }).hidden).toBe("No");
  });
});

describe("the keys of the alarm", () => {
  const sentence = (method: string, i: number) => new Uint8Array(hash(Buffer.from(`${ALARM_SENTENCE}:${method}:${i}`)));
  const first = (make: (i: number) => string | null) => {
    for (let i = 0; ; i++) {
      const point = make(i);
      if (point) return point;
    }
  };
  const orNull = <T>(f: () => T) => {
    try {
      return f();
    } catch {
      return null;
    }
  };

  it("come out of the sentence, so nobody has their private keys", () => {
    const ed = first((i) => orNull(() => bytesToHex(ed25519.Point.fromBytes(sentence("ed25519", i)).multiply(8n).toBytes())));
    expect(ed).toBe(NOBODYS_ED25519);
    const p = first((i) =>
      orNull(() => {
        const point = p256.Point.fromBytes(new Uint8Array([2, ...sentence("p256", i)]));
        point.assertValidity();
        return bytesToHex(point.toBytes(false));
      })
    );
    expect(p).toBe(NOBODYS_P256);
  });
});

describe("hidden limits", () => {
  const limits = { recipients: [XLM, PAYEE], perPaymentUsdE7: 100n, perDayUsdE7: 250n, salt: newLimitsSalt() };

  it("change their root with every part of them", () => {
    const roots = [
      limits,
      { ...limits, recipients: [PAYEE, XLM] },
      { ...limits, recipients: [XLM] },
      { ...limits, perPaymentUsdE7: 101n },
      { ...limits, perDayUsdE7: 251n },
      { ...limits, salt: newLimitsSalt() },
    ].map(hiddenLimitsRoot);
    expect(new Set(roots).size).toBe(roots.length);
    expect(roots.every((r) => /^[0-9a-f]{64}$/.test(r))).toBe(true);
  });

  it("refuse an empty or endless list and a daily limit below the one per payment", () => {
    expect(() => hiddenLimitsRoot({ ...limits, recipients: [] })).toThrow(/1 to 256/);
    expect(() => hiddenLimitsRoot({ ...limits, recipients: Array<string>(257).fill(PAYEE) })).toThrow(/1 to 256/);
    expect(() => hiddenLimitsRoot({ ...limits, perDayUsdE7: 99n })).toThrow(/daily limit/);
    expect(() => hiddenLimitsInputs(limits, VAULT, limits)).toThrow(/not on the hidden list/);
  });
});

import { describe, expect, it } from "vitest";
import { StellarSdk } from "@parsec/sdk";
import { createWalletTools, walletFromEnv } from "../src/wallet.js";

const VAULT = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const SECRET = StellarSdk.Keypair.random().secret();
const CONFIG = { rpcUrl: "http://127.0.0.1:9", networkPassphrase: StellarSdk.Networks.TESTNET, apiUrl: "", contracts: {} };

describe("agent wallet of the local MCP server", () => {
  it("exists only with a vault and an agent key", () => {
    expect(walletFromEnv({})).toBeNull();
    expect(walletFromEnv({ PARSEC_VAULT_ID: VAULT, PARSEC_AGENT_SECRET: SECRET })).toEqual({ vaultId: VAULT, agentSecret: SECRET });
    expect(() => walletFromEnv({ PARSEC_VAULT_ID: VAULT })).toThrow(/PARSEC_AGENT_SECRET/);
    expect(() => walletFromEnv({ PARSEC_AGENT_SECRET: SECRET, PARSEC_VAULT_ID: "GABC" })).toThrow(/PARSEC_VAULT_ID/);
  });

  it("reads the hidden limits from the settings that the owner's page writes", () => {
    const env = { PARSEC_VAULT_ID: VAULT, PARSEC_AGENT_SECRET: SECRET };
    const limits = { payees: [VAULT], perTxUsd: 0.5, dailyUsd: 2, saltHex: "0a1b" };
    expect(walletFromEnv({ ...env, PARSEC_HIDDEN_LIMITS: JSON.stringify(limits) })?.hidden).toEqual({
      recipients: [VAULT],
      perPaymentUsdE7: 5_000_000n,
      perDayUsdE7: 20_000_000n,
      salt: 0x0a1bn,
    });
    for (const bad of ["{", JSON.stringify({ ...limits, payees: [] }), JSON.stringify({ ...limits, saltHex: "xyz" })]) {
      expect(() => walletFromEnv({ ...env, PARSEC_HIDDEN_LIMITS: bad })).toThrow(/PARSEC_HIDDEN_LIMITS/);
    }
  });

  const buy = (answer: () => Response, args: Record<string, unknown>) =>
    createWalletTools({ vaultId: VAULT, agentSecret: SECRET }, CONFIG, async () => answer())
      .find((t) => t.name === "parsec_buy")!
      .run(args);

  it("asks which helper before it takes a budget back, and keeps to positive amounts", async () => {
    const hire = (args: Record<string, unknown>) => createWalletTools({ vaultId: VAULT, agentSecret: SECRET }, CONFIG).find((t) => t.name === "parsec_hire_helper")!.run(args);
    await expect(hire({ perPaymentUsd: 0.01, perDayUsd: 0.02, end: true })).rejects.toThrow(/Name the helper/);
    await expect(hire({ perPaymentUsd: 0, perDayUsd: 0.02 })).rejects.toThrow();
  });

  it("returns a free answer without paying", async () => {
    await expect(buy(() => new Response("hello"), { url: "https://example.org/a" })).resolves.toEqual({ httpStatus: 200, paid: null, answer: "hello" });
  });

  it("stops before it signs when the price is too high or in another scheme", async () => {
    const ask = (over: Record<string, unknown>) => () =>
      new Response(JSON.stringify({ accepts: [{ scheme: "exact", network: "stellar:testnet", asset: VAULT, payTo: VAULT, amount: "500000", maxTimeoutSeconds: 60, ...over }] }), { status: 402 });
    await expect(buy(ask({}), { url: "https://example.org/a", maxXlm: 0.01 })).rejects.toThrow(/above the 100000/);
    await expect(buy(ask({ network: "eip155:8453" }), { url: "https://example.org/a" })).rejects.toThrow(/does not accept/);
  });
});

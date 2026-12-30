import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadDeployments } from "../src/cli.js";
import { openShop, paint, runTry, stepText, summaryText, type TryNetwork, type TryResult } from "../src/try.js";

const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SHOP = "GBCQLCZJXUKPCP2DK6BIV7WOROXBQDWDWW55B2ZXYZV7LZXTTFHDCGGX";
const HASH = "ab".repeat(32);
const step = { title: "The agent buys", lines: ["Paid."], txHash: HASH, explorerUrl: `https://stellar.expert/explorer/testnet/tx/${HASH}` };
const decode = (header: string | null) => JSON.parse(Buffer.from(header!, "base64").toString("utf8")) as Record<string, unknown>;

const result: TryResult = {
  network: "stellar:testnet",
  walletId: XLM_SAC,
  walletUrl: `https://stellar.expert/explorer/testnet/contract/${XLM_SAC}`,
  agent: SHOP,
  steps: [step, { ...step, refused: { code: 13, name: "PerTxCapExceeded" } }],
  depositXlm: "20.00",
  leftXlm: "19.95",
  stopped: true,
  seconds: 31,
};

describe("parsec try", () => {
  it("has every contract it needs in the deployment file", () => {
    const d = loadDeployments();
    expect(d.contracts.batchId).toMatch(/^C[A-Z2-7]{55}$/);
    expect(d.wasmHashes?.treasury).toMatch(/^[0-9a-f]{64}$/);
    expect(d.merchantPublicKey).toMatch(/^G[A-Z2-7]{55}$/);
  });

  it("runs a shop that asks with 402, settles what it is handed, and only then delivers", async () => {
    const settle = vi.fn(async () => HASH);
    const shop = await openShop({ "/weather": { amount: 500_000n, payTo: SHOP, answer: "clear" } }, XLM_SAC, settle);
    try {
      expect((await fetch(shop.url("/nothing"))).status).toBe(404);
      const asked = await fetch(shop.url("/weather"));
      expect(asked.status).toBe(402);
      const { x402Version, accepts } = decode(asked.headers.get("PAYMENT-REQUIRED")) as { x402Version: number; accepts: Array<Record<string, unknown>> };
      expect(x402Version).toBe(2);
      expect(accepts[0]).toMatchObject({ scheme: "exact", network: "stellar:testnet", asset: XLM_SAC, amount: "500000", payTo: SHOP });
      expect(settle).not.toHaveBeenCalled();

      const signed = Buffer.from(JSON.stringify({ payload: { transaction: "AAAA" } })).toString("base64");
      const paid = await fetch(shop.url("/weather"), { headers: { "PAYMENT-SIGNATURE": signed } });
      expect(settle).toHaveBeenCalledExactlyOnceWith("AAAA");
      expect(await paid.text()).toBe("clear");
      expect(decode(paid.headers.get("PAYMENT-RESPONSE"))).toMatchObject({ success: true, transaction: HASH });

      settle.mockRejectedValueOnce(new Error("the payment ended as FAILED"));
      const failed = await fetch(shop.url("/weather"), { headers: { "PAYMENT-SIGNATURE": signed } });
      expect([failed.status, failed.headers.get("PAYMENT-RESPONSE")]).toEqual([502, null]);
    } finally {
      shop.close();
    }
  });

  it("never writes over the keys of an earlier wallet", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parsec-try-"));
    fs.writeFileSync(path.join(dir, "parsec-owner.json"), "earlier");
    await expect(runTry({} as TryNetwork, { keepIn: dir })).rejects.toThrow("exists already");
    expect(fs.readFileSync(path.join(dir, "parsec-owner.json"), "utf8")).toBe("earlier");
  });

  it("names the error of the contract at a refusal, and colours nothing in a pipe", () => {
    const plain = paint(false);
    expect(stepText(result.steps[1]!, 3, plain)).toContain("REFUSED by the contract: #13 PerTxCapExceeded");
    expect(stepText(step, 2, plain)).not.toContain("REFUSED");
    const long = stepText({ ...step, lines: ["seven letters ".repeat(20).trim()] }, 2, plain).split("\n").slice(1, -2);
    expect(long.length).toBeGreaterThan(2);
    expect(long.every((l) => l.length <= 91 && /^ {3}\S.*(seven|letters)$/.test(l))).toBe(true);
    const text = summaryText(result, plain);
    expect(text).toContain("19.95 of 20.00 XLM are still in the wallet.");
    expect(text).toContain("the 1 refusals");
    expect(text).not.toContain("\u001b[");
    expect(summaryText(result, paint(true))).toContain("\u001b[");
  });

  it("says which file is the agent's and which one stops it", () => {
    const text = summaryText({ ...result, kept: { settings: "./parsec-agent.json", owner: "./parsec-owner.json" } }, paint(false));
    expect(text).toContain("Paste ./parsec-agent.json into the MCP settings");
    expect(text).toContain("/parsec.tgz stop ./parsec-owner.json");
  });
});

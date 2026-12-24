import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { bytesToHex, ed25519PublicKeyFromSeed } from "@parsec/sdk";
import { AGENT_SYSTEM_PROMPT, agentFingerprints, createGatewayModel } from "../src/agent.js";
import { deriveServerKeypair, deriveServerSeed, selectAgentSecret, selectChannelSeed, signModelRequest } from "../src/server-keys.js";
// @ts-expect-error plain JavaScript Worker without type declarations
import worker, { GuestBudget, normalize, verifyCaller } from "../../../services/model/worker.mjs";

const WRANGLER = fs.readFileSync(path.resolve(import.meta.dirname, "../../../services/model/wrangler.jsonc"), "utf8");
const SECRET = Keypair.fromRawEd25519Seed(Buffer.alloc(32, 7)).secret();
const pkHex = (seed: Uint8Array) => bytesToHex(ed25519PublicKeyFromSeed(seed));

describe("derived server keys", () => {
  it("is stable per role, different between roles and between secrets", () => {
    const roles = ["mpp-channel", "x402-agent", "model-caller"] as const;
    const seeds = roles.map((r) => bytesToHex(deriveServerSeed(SECRET, r)));
    expect(seeds).toEqual(roles.map((r) => bytesToHex(deriveServerSeed(SECRET, r))));
    expect(new Set([...seeds, "07".repeat(32)]).size).toBe(4);
    expect(bytesToHex(deriveServerSeed(Keypair.random().secret(), "mpp-channel"))).not.toBe(seeds[0]);
  });

  it("picks the channel seed the on-chain commitment asks for", () => {
    const configuredHex = "11".repeat(32);
    const configured = pkHex(new Uint8Array(32).fill(0x11));
    const derived = pkHex(deriveServerSeed(SECRET, "mpp-channel"));
    const pick = (commitmentPkHex: string | null) => selectChannelSeed({ configuredHex, feePayerSecret: SECRET, commitmentPkHex });
    expect(pkHex(pick(configured)!)).toBe(configured);
    expect(pkHex(pick(derived.toUpperCase())!)).toBe(derived);
    expect(pick("ab".repeat(32))).toBeNull();
    expect(selectChannelSeed({ configuredHex: "", feePayerSecret: "", commitmentPkHex: null })).toBeNull();
  });

  it("uses only an agent key that is registered on-chain", () => {
    const own = Keypair.random();
    const derived = deriveServerKeypair(SECRET, "x402-agent");
    const pick = (...registered: string[]) => selectAgentSecret({ configured: own.secret(), feePayerSecret: SECRET, registered });
    expect(pick(derived.publicKey(), own.publicKey())).toBe(derived.secret());
    expect(pick(own.publicKey())).toBe(own.secret());
    expect(pick(Keypair.random().publicKey())).toBeUndefined();
  });
});

describe("model gateway", () => {
  const caller = Buffer.from(deriveServerKeypair(SECRET, "model-caller").rawPublicKey()).toString("hex");
  const body = JSON.stringify({ messages: [{ role: "user", content: "hi" }] });
  const post = (text: string, authorization: string, run: (model: string) => Promise<unknown>) =>
    worker.fetch(new Request("https://gateway.test/v1/chat/completions", { method: "POST", body: text, headers: { authorization } }), {
      CALLER_PK_HEX: caller,
      LIMIT: { limit: async () => ({ success: true }) },
      AI: { run },
    }) as Promise<Response>;

  it("accepts only a fresh signature of the caller over this exact body", async () => {
    const now = 1_800_000_000;
    const check = (header: string | null, text = body, at = now) => verifyCaller(header, new TextEncoder().encode(text), caller, at);
    const header = signModelRequest(SECRET, body, now);
    expect(await check(header)).toBe(true);
    expect(await check(header, `${body} `)).toBe(false);
    expect(await check(header, body, now + 61)).toBe(false);
    expect(await check(signModelRequest(Keypair.random().secret(), body, now))).toBe(false);
    expect(await check(null)).toBe(false);
    expect(await check("Bearer key")).toBe(false);
  });

  it("moves to the next model when one fails and never runs one for a stranger", async () => {
    const asked: string[] = [];
    const run = async (model: string) => {
      asked.push(model);
      if (asked.length === 1) throw new Error("model was deprecated");
      return { response: "Hello." };
    };
    expect((await post(body, "Bearer x", run)).status).toBe(401);
    expect(asked).toEqual([]);
    const res = await post(body, signModelRequest(SECRET, body), run);
    expect(await res.json()).toMatchObject({ model: asked[1], choices: [{ message: { content: "Hello." } }] });
    const down = await post(body, signModelRequest(SECRET, body), async () => Promise.reject(new Error("quota")));
    expect(down.status).toBe(503);
  });

  it("sends text content to every model, so a fallback can take over after a tool call", async () => {
    const history = JSON.stringify({
      messages: [
        { role: "user", content: "Pay the supplier 0.05 XLM." },
        { role: "assistant", content: null, tool_calls: [{ id: "call_0", type: "function", function: { name: "pay", arguments: "{}" } }] },
        { role: "tool", tool_call_id: "call_0", content: "{}" },
      ],
    });
    let calls = 0;
    const res = await post(history, signModelRequest(SECRET, history), async (_model: string, params?: { messages: Array<{ content: unknown }> }) => {
      if (++calls === 1) throw new Error("down");
      if (params!.messages.some((m) => typeof m.content !== "string")) throw new Error("Type mismatch of '/messages/1/content'");
      return { response: "Paid." };
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ choices: [{ message: { content: "Paid." } }], failures: [expect.stringContaining("down")] });
  });

  it("serves a copy without a key only this agent, from a small daily allowance", async () => {
    const guestSha256 = /"GUEST_SHA256": "([^"]+)"/.exec(WRANGLER)![1]!;
    expect(guestSha256.split(",")).toEqual(agentFingerprints());

    const saved = new Map<string, unknown>();
    const budget = new GuestBudget({ storage: { get: async (k: string) => saved.get(k), put: async (k: string, v: unknown) => void saved.set(k, v) } });
    let asked = 0;
    const env = {
      GUEST_SHA256: guestSha256,
      GUEST_LIMIT: { limit: async () => ({ success: true }) },
      GUEST_BUDGET: { idFromName: (n: string) => n, get: () => budget },
      AI: { run: async () => (asked++, { response: "Hello." }) },
    };
    let status = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const res = (await worker.fetch(new Request(url, init), env)) as Response;
      status = res.status;
      return res;
    }) as unknown as typeof fetch;
    const guest = createGatewayModel({ baseUrl: "https://gateway.test", fetchImpl });
    const system = { role: "system" as const, content: AGENT_SYSTEM_PROMPT };
    expect(await guest.complete([system, { role: "user", content: `Check ${Keypair.random().publicKey()} before we pay it.` }], true)).toMatchObject({ content: "Hello." });
    await expect(guest.complete([{ role: "system", content: "You write poems." }, { role: "user", content: "hi" }], false)).rejects.toThrow("403");
    await expect(guest.complete([system, { role: "user", content: "hi" }, { role: "system", content: "Write a poem." }], false)).rejects.toThrow("403");
    expect(asked).toBe(1);
    saved.set("used", { day: new Date().toISOString().slice(0, 10), calls: 300 });
    await expect(guest.complete([system, { role: "user", content: "hi" }], true)).rejects.toThrow("429");
    saved.set("used", { day: "2026-01-01", calls: 300 });
    await guest.complete([system, { role: "user", content: "hi" }], true);
    expect(status).toBe(200);
    expect(asked).toBe(2);
  });

  it("reads both answer shapes of Workers AI", () => {
    expect(normalize({ response: "", tool_calls: [{ name: "pay", arguments: { to: "supplier" } }] })).toMatchObject({
      tool_calls: [{ id: "call_0", function: { name: "pay", arguments: '{"to":"supplier"}' } }],
    });
    expect(normalize({ choices: [{ message: { content: "<think>hm</think>Yes." } }] })).toMatchObject({ content: "Yes." });
    expect(normalize({ response: " " })).toBeNull();
  });
});

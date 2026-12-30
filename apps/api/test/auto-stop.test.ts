import { createHash, randomBytes } from "node:crypto";
import { Account, Address, Keypair, Networks, Operation, TransactionBuilder, authorizeEntry, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import express from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import { AutoStopWatcher, deriveCardWrapKey, registerAutoStopRoutes, verifySignedAgentRefusal } from "../src/auto-stop.js";
import type { ApiConfig } from "../src/config.js";
import type { ParsecRelay } from "../src/relay.js";

const VAULT_ID = "CD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4LCHI";
const TOKEN_ID = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const NO_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

async function buildSignedTransferTx(opts: {
  vaultId: string;
  signer: Keypair | null;
  nonce: bigint;
  payTo?: string;
  amount?: bigint;
  tamperAmountAfterSign?: boolean;
}): Promise<string> {
  const args = [
    nativeToScVal(opts.vaultId, { type: "address" }),
    nativeToScVal(opts.payTo ?? Keypair.random().publicKey(), { type: "address" }),
    nativeToScVal(opts.amount ?? 50_000_000n, { type: "i128" }),
  ];
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(opts.vaultId).toScAddress(),
        nonce: xdr.Int64.fromString(opts.nonce.toString()),
        signatureExpirationLedger: 999_999,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({ contractAddress: Address.fromString(TOKEN_ID).toScAddress(), functionName: "transfer", args })
      ),
      subInvocations: [],
    }),
  });
  const entry = opts.signer ? await authorizeEntry(unsigned, opts.signer, 999_999, Networks.TESTNET) : unsigned;
  if (opts.tamperAmountAfterSign) {
    // Mutate the signed invocation's amount after signing so Ed25519 signature verification must fail.
    const raw = entry as unknown as { rootInvocation: { function: { value: { args: xdr.ScVal[] } } } };
    raw.rootInvocation.function.value.args[2] = nativeToScVal(999_000_000n, { type: "i128" });
  }
  return new TransactionBuilder(new Account(NO_ACCOUNT, "0"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(Operation.invokeContractFunction({ contract: TOKEN_ID, function: "transfer", args, auth: [entry] }))
    .setTimeout(30)
    .build()
    .toXDR();
}

describe("the stop after refused payments", () => {
  it("encrypts card secret at rest, ignores forged, replayed and allowed payments, and uses the card after 3 real refusals", async () => {
    const owner = Keypair.random().publicKey();
    const agent = Keypair.random();
    const attacker = Keypair.random();
    const cardSecretHex = randomBytes(32).toString("hex");
    const cardHashHex = createHash("sha256").update(Buffer.from(cardSecretHex, "hex")).digest("hex");

    const stopByCard = vi.fn(async () => ({
      txHash: "aa".repeat(32),
      explorerUrl: `https://stellar.expert/explorer/testnet/tx/${"aa".repeat(32)}`,
    }));
    // What the vault says about a payment now: it refuses everybody but the approved shop.
    const refusalCode = vi.fn(async (): Promise<number | null> => 10);

    const watcher = new AutoStopWatcher({
      networkPassphrase: Networks.TESTNET,
      relay: {
        readStopCard: vi.fn(async () => ({ hashHex: cardHashHex, stoppedAt: null, madeAt: 100 })),
        stopByCard,
      },
      wrapKey: deriveCardWrapKey(Keypair.random().secret()),
      refusalCode,
    });

    const enrolled = await watcher.enroll({
      owner,
      vaultIds: [VAULT_ID],
      agent: agent.publicKey(),
      cardSecretHex,
      threshold: 3,
      windowSecs: 3_600,
    });
    expect(enrolled.ok).toBe(true);

    // Neither the kept rules nor the status hold the secret in the clear.
    const rules = () => [...(watcher as unknown as { rules: Map<string, { encryptedSecret: unknown }> }).rules.values()];
    expect(rules()[0]!.encryptedSecret).toMatchObject({ ciphertextHex: expect.any(String) });
    expect(JSON.stringify([rules(), watcher.getStatus(owner)])).not.toContain(cardSecretHex);

    // 10 unsigned, attacker-signed, and tampered refusals MUST NOT count or stop the wallet.
    for (let i = 0; i < 4; i++) {
      const unsignedTx = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: null, nonce: BigInt(100 + i) });
      const res = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: unsignedTx, nowMs: 1_000_000 + i * 1_000 });
      expect(res.counted).toBe(false);
    }
    for (let i = 0; i < 4; i++) {
      const forgedTx = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: attacker, nonce: BigInt(200 + i) });
      const res = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: forgedTx, nowMs: 1_010_000 + i * 1_000 });
      expect(res.counted).toBe(false);
    }
    for (let i = 0; i < 2; i++) {
      const tamperedTx = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: BigInt(300 + i), tamperAmountAfterSign: true });
      const res = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: tamperedTx, nowMs: 1_020_000 + i * 1_000 });
      expect(res.counted).toBe(false);
    }
    expect(stopByCard).not.toHaveBeenCalled();
    expect(refusalCode).not.toHaveBeenCalled();

    // A shop holds signed payments of its customer. The vault allows them, so they stop nobody. Neither do
    // an old price (#21), a stop (#24) or a used nonce, whoever sends them in.
    for (const [i, code] of [null, null, null, null, 21, 24].entries()) {
      refusalCode.mockResolvedValueOnce(code);
      const paid = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: BigInt(400 + i) });
      expect(await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: paid, nowMs: 1_030_000 + i })).toMatchObject({ counted: false, ignoredReason: "not_refused", count: 0 });
    }
    // Without an answer from the ledger nothing counts, and the same payment may be asked about again.
    refusalCode.mockRejectedValueOnce(new Error("RPC busy"));
    const later = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: 500n });
    await expect(watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: later, nowMs: 1_040_000 })).rejects.toThrow("RPC busy");
    refusalCode.mockResolvedValueOnce(null);
    expect(await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: later, nowMs: 1_040_001 })).toMatchObject({ ignoredReason: "not_refused" });
    expect(stopByCard).not.toHaveBeenCalled();

    // 1 valid refusal replayed 5 times must count only ONCE (duplicate nonce rejected).
    const valid1 = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: 1001n });
    const r1 = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: valid1, nowMs: 2_000_000 });
    expect(r1).toMatchObject({ counted: true, count: 1, threshold: 3, triggered: null });
    for (let i = 0; i < 4; i++) {
      const dup = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: valid1, nowMs: 2_001_000 + i * 500 });
      expect(dup).toMatchObject({ counted: false, ignoredReason: "duplicate_nonce", count: 1 });
    }
    expect(stopByCard).not.toHaveBeenCalled();

    // 2nd distinct valid agent-signed refusal -> count 2, still not stopped.
    const valid2 = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: 1002n });
    const r2 = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: valid2, nowMs: 2_010_000 });
    expect(r2).toMatchObject({ counted: true, count: 2, threshold: 3, triggered: null });
    expect(stopByCard).not.toHaveBeenCalled();

    // The same card again, with one more wallet: what was counted stays.
    await watcher.enroll({ owner, vaultIds: [VAULT_ID, TOKEN_ID], agent: agent.publicKey(), cardSecretHex });
    expect(watcher.getStatus(owner, 2_015_000)).toMatchObject({ recentRefusals: 2, vaultIds: [VAULT_ID, TOKEN_ID] });

    // The third one within the hour uses the card, once, and ends approvals of every wallet with it.
    const valid3 = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: 1003n });
    const r3 = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: valid3, nowMs: 2_020_000 });
    expect(r3.counted).toBe(true);
    expect(r3.count).toBe(3);
    expect(r3.triggered).not.toBeNull();
    expect(r3.triggered!.txHash).toBe("aa".repeat(32));
    expect(stopByCard).toHaveBeenCalledTimes(1);
    expect(stopByCard).toHaveBeenCalledWith(owner, cardSecretHex, [VAULT_ID, TOKEN_ID]);
    expect(rules()[0]!.encryptedSecret).toBeNull();
    expect(watcher.getStatus(owner, 2_020_000)).toMatchObject({ active: false, triggered: { refusalCount: 3 } });
  });

  it("exposes HTTP enroll, status, refusal reporting, and owner revoke routes without leaking the card secret", async () => {
    const owner = Keypair.random().publicKey();
    const agent = Keypair.random();
    const cardSecretHex = randomBytes(32).toString("hex");
    const cardHashHex = createHash("sha256").update(Buffer.from(cardSecretHex, "hex")).digest("hex");
    const stopByCard = vi.fn(async () => ({ txHash: "bb".repeat(32), explorerUrl: "https://example.test/tx" }));

    const app = express();
    app.use(express.json());
    const config = {
      networkPassphrase: Networks.TESTNET,
      feePayerSecret: Keypair.random().secret(),
      deployment: { contracts: { stopCardId: VAULT_ID } },
    } as unknown as ApiConfig;
    const relay = {
      readStopCard: vi.fn(async () => ({ hashHex: cardHashHex, stoppedAt: null, madeAt: 10 })),
      stopByCard,
    } as unknown as ParsecRelay;
    registerAutoStopRoutes(app, { config, relay, rateLimit: (_q, _s, next) => next(), recordSession: vi.fn(), refusalCode: async () => 10 });

    const enrollRes = await request(app)
      .post("/api/auto-stop")
      .send({ owner, vaultIds: [VAULT_ID], agent: agent.publicKey(), cardSecretHex, threshold: 3, windowSecs: 3_600 });
    expect(enrollRes.status).toBe(201);
    expect(enrollRes.body.active).toBe(true);
    expect(JSON.stringify(enrollRes.body)).not.toContain(cardSecretHex);

    const statusRes = await request(app).get(`/api/auto-stop/${owner}`);
    expect(statusRes.status).toBe(200);
    expect(statusRes.body.active).toBe(true);
    expect(JSON.stringify(statusRes.body)).not.toContain(cardSecretHex);

    const transactionXdr = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: 9n });
    const reported = await request(app).post(`/api/auto-stop/${owner}/refusals`).send({ vaultId: VAULT_ID, transactionXdr });
    expect(reported.body).toMatchObject({ counted: true, count: 1, threshold: 3 });

    const badRevoke = await request(app).delete(`/api/auto-stop/${owner}`).send({ cardSecretHex: "0".repeat(64) });
    expect(badRevoke.status).toBe(403);
    const okRevoke = await request(app).delete(`/api/auto-stop/${owner}`).send({ cardSecretHex });
    expect(okRevoke.status).toBe(200);
    expect(okRevoke.body.revoked).toBe(true);

    const afterRevoke = await request(app).get(`/api/auto-stop/${owner}`);
    expect(afterRevoke.body.active).toBe(false);
  });

  it("verifies Ed25519 Soroban authorization payload signatures directly", async () => {
    const agent = Keypair.random();
    const okTx = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: 77n });
    const res = verifySignedAgentRefusal({
      transactionXdr: okTx,
      networkPassphrase: Networks.TESTNET,
      expectedVaultId: VAULT_ID,
      expectedAgent: agent.publicKey(),
    });
    expect(res).toMatchObject({ ok: true, vaultId: VAULT_ID, agent: agent.publicKey(), nonce: "77" });
  });

  it("does not let allowed payments evict a counted refusal nonce and enable replay stop", async () => {
    const owner = Keypair.random().publicKey();
    const agent = Keypair.random();
    const cardSecretHex = randomBytes(32).toString("hex");
    const cardHashHex = createHash("sha256").update(Buffer.from(cardSecretHex, "hex")).digest("hex");
    const stopByCard = vi.fn(async () => ({ txHash: "cc".repeat(32), explorerUrl: "https://example.test/tx" }));
    const refusalCode = vi.fn(async (): Promise<number | null> => 10);

    const watcher = new AutoStopWatcher({
      networkPassphrase: Networks.TESTNET,
      relay: {
        readStopCard: vi.fn(async () => ({ hashHex: cardHashHex, stoppedAt: null, madeAt: 100 })),
        stopByCard,
      },
      wrapKey: deriveCardWrapKey(Keypair.random().secret()),
      refusalCode,
    });

    await watcher.enroll({ owner, vaultIds: [VAULT_ID], agent: agent.publicKey(), cardSecretHex, threshold: 3, windowSecs: 3_600 });

    const singleRefused = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: 9001n });
    const first = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: singleRefused, nowMs: 1_000_000 });
    expect(first).toMatchObject({ counted: true, count: 1 });

    // 205 allowed payments from the same agent must not evict nonce 9001 from seenNonces.
    refusalCode.mockResolvedValue(null);
    for (let i = 0; i < 205; i++) {
      const allowedTx = await buildSignedTransferTx({ vaultId: VAULT_ID, signer: agent, nonce: BigInt(20_000 + i) });
      const r = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: allowedTx, nowMs: 1_010_000 + i });
      expect(r.counted).toBe(false);
    }

    // Replaying the same single refused transaction must still be ignored as duplicate_nonce.
    refusalCode.mockResolvedValue(10);
    const replay = await watcher.recordSignedRefusal({ owner, vaultId: VAULT_ID, transactionXdr: singleRefused, nowMs: 1_020_000 });
    expect(replay).toMatchObject({ counted: false, ignoredReason: "duplicate_nonce", count: 1 });
    expect(stopByCard).not.toHaveBeenCalled();
    // More than 200 signatures: a busy machine needs longer than the usual 5 seconds.
  }, 20_000);
});

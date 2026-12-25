import { describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import { Keypair } from "@stellar/stellar-sdk";
import { NOBODYS_ED25519, NOBODYS_P256, bytesToHex, signDrill } from "@parsec/sdk";
import { registerAlarmRoutes } from "../src/alarm-routes.js";
import type { ApiConfig } from "../src/config.js";
import type { AlarmState, ParsecRelay } from "../src/relay.js";

const NETWORK = "Test SDF Network ; September 2015";
const CARD = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const DRILL = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const FINDER = Keypair.random().publicKey();
const TX = { txHash: "ab".repeat(32), explorerUrl: "https://stellar.expert/x", ledger: 100, cpuInstructions: 1 };

function setup() {
  let raisedAt: number | null = null;
  const alarm = (over: Partial<AlarmState>): AlarmState => ({ ed25519Hex: NOBODYS_ED25519, p256Hex: NOBODYS_P256, drillLedgers: null, raisedAt: null, latestLedger: 100, reward: [], ...over });
  const readAlarm = vi.fn(async (id: string) => (id === DRILL ? alarm({ ed25519Hex: "aa", drillLedgers: 24, raisedAt }) : alarm({ reward: [{ code: "XLM", amount: 1000 }] })));
  const raiseAlarm = vi.fn(async () => {
    raisedAt = 100;
    return TX;
  });
  const tryPayment = vi.fn(async () => (raisedAt ? { allowed: false, errorCode: "ContractError #8", errorName: "Stopped" } : { allowed: true, errorCode: "NONE", errorName: "NONE" }));
  const recordSession = vi.fn();
  const app = express();
  app.use(express.json());
  const config = { networkPassphrase: NETWORK, deployment: { contracts: { stopCardId: CARD }, alarmDrill: { stopCardId: DRILL, vaultId: CARD, agent: FINDER, payee: FINDER } } } as unknown as ApiConfig;
  registerAlarmRoutes(app, { config, relay: { readAlarm, raiseAlarm, tryPayment } as unknown as ParsecRelay, rateLimit: (_q, _s, next) => next(), recordSession });
  return { app, raiseAlarm, recordSession };
}
const sign = (contractId = DRILL, finder = FINDER) => bytesToHex(signDrill({ networkPassphrase: NETWORK, contractId, finder }));

describe("/api/alarm", () => {
  it("shows the keys, the reward and a wallet that the drill stops", async () => {
    const { app, raiseAlarm, recordSession } = setup();
    const before = (await request(app).get("/api/alarm")).body;
    expect(before).toMatchObject({ contractId: CARD, ed25519Hex: NOBODYS_ED25519, raisedAt: null, reward: [{ code: "XLM", amount: 1000 }], drill: { contractId: DRILL, quietAt: null, payment: { allowed: true } } });

    const raised = await request(app).post("/api/alarm/drill").send({ finder: FINDER, signatureHex: sign() });
    expect(raised.status).toBe(200);
    expect(raised.body.txHash).toBe(TX.txHash);
    expect(raiseAlarm).toHaveBeenCalledWith({ stopCardId: DRILL, finder: FINDER, signatureHex: sign() });
    expect(recordSession).toHaveBeenCalledOnce();

    const after = (await request(app).get("/api/alarm")).body;
    expect(after.raisedAt).toBeNull();
    expect(after.drill).toMatchObject({ raisedAt: 100, quietAt: 125, payment: { allowed: false } });
    expect((await request(app).post("/api/alarm/drill").send({ finder: FINDER, signatureHex: sign() })).status).toBe(409);
  });

  it("sends nothing for a signature of another key, another finder or another contract", async () => {
    const { app, raiseAlarm } = setup();
    const post = (body: object) => request(app).post("/api/alarm/drill").send(body);
    const other = Keypair.random();
    expect((await post({ finder: FINDER, signatureHex: bytesToHex(new Uint8Array(other.sign(Buffer.from("x")))) })).status).toBe(401);
    expect((await post({ finder: other.publicKey(), signatureHex: sign() })).status).toBe(401);
    expect((await post({ finder: FINDER, signatureHex: sign(CARD) })).status).toBe(401);
    expect((await post({ finder: "x", signatureHex: sign() })).status).toBe(400);
    expect(raiseAlarm).not.toHaveBeenCalled();
  });
});

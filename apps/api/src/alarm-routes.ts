import type { Express, RequestHandler } from "express";
import { Keypair } from "@stellar/stellar-sdk";
import { buildAlarmMessage, drillKeypair } from "@parsec/sdk";
import { z } from "zod";
import type { ApiConfig } from "./config.js";
import type { AuditRecord } from "./discovery.js";
import { UsageLimit } from "./limits.js";
import type { ParsecRelay } from "./relay.js";

const DrillSchema = z.object({
  finder: z.string().regex(/^[GC][A-Z2-7]{55}$/),
  signatureHex: z.string().regex(/^[0-9a-f]{128}$/),
});
/** Every drill is one transaction of the sponsor. */
const DRILLS = { perVisitor: 6, windowMs: 3_600_000, perDay: 200 };
/** Far below the limits of the wallet, so only the alarm can refuse it. */
const TRIAL_STROOPS = 100_000n;
const CACHE_MS = 4_000;

/** The signature alarm: read by everybody, and raised here only in the drill. */
export function registerAlarmRoutes(
  app: Express,
  { config, relay, rateLimit, recordSession }: { config: ApiConfig; relay: ParsecRelay; rateLimit: RequestHandler; recordSession: (entry: Omit<AuditRecord, "source" | "timestamp" | "explorerUrl">) => void }
): void {
  const { alarmDrill, contracts } = config.deployment;
  const { stopCardId } = contracts;
  const drills = new UsageLimit(DRILLS);
  let cached: { at: number; value: Promise<unknown> } | null = null;

  const readDrill = async () => {
    if (!alarmDrill) return null;
    const [alarm, payment] = await Promise.all([
      relay.readAlarm!(alarmDrill.stopCardId),
      relay.tryPayment!({ vaultId: alarmDrill.vaultId, agent: alarmDrill.agent, payee: alarmDrill.payee, amountStroops: TRIAL_STROOPS }),
    ]);
    const quietAt = alarm.raisedAt !== null && alarm.drillLedgers !== null ? alarm.raisedAt + alarm.drillLedgers + 1 : null;
    return { contractId: alarmDrill.stopCardId, vaultId: alarmDrill.vaultId, ...alarm, quietAt, trialXlm: Number(TRIAL_STROOPS) / 1e7, payment };
  };

  app.get("/api/alarm", rateLimit, async (_req, res) => {
    if (!relay.readAlarm || !relay.tryPayment || !stopCardId) return res.status(503).json({ error: "This deployment has no signature alarm" });
    if (!cached || Date.now() - cached.at > CACHE_MS) {
      const value = Promise.all([relay.readAlarm(stopCardId), readDrill()]).then(([alarm, drill]) => ({ contractId: stopCardId, ...alarm, drill }));
      cached = { at: Date.now(), value };
    }
    try {
      res.setHeader("Cache-Control", "no-store");
      return res.status(200).json(await cached.value);
    } catch (err) {
      cached = null;
      return res.status(502).json({ error: err instanceof Error ? err.message : "The alarm could not be read" });
    }
  });

  app.post("/api/alarm/drill", rateLimit, async (req, res) => {
    const body = DrillSchema.safeParse(req.body);
    if (!body.success) return res.status(400).json({ error: "Expected { finder: <G... or C...>, signatureHex: <64-byte Ed25519 signature> }" });
    if (!relay.raiseAlarm || !relay.readAlarm || !alarmDrill) return res.status(503).json({ error: "This deployment has no drill" });
    const { finder, signatureHex } = body.data;
    const message = buildAlarmMessage({ networkPassphrase: config.networkPassphrase, contractId: alarmDrill.stopCardId, finder });
    if (!Keypair.fromPublicKey(drillKeypair().publicKey()).verify(Buffer.from(message), Buffer.from(signatureHex, "hex"))) {
      return res.status(401).json({ error: "The signature is not one of the drill key for this finder" });
    }
    try {
      const { raisedAt } = await relay.readAlarm(alarmDrill.stopCardId);
      if (raisedAt !== null) return res.status(409).json({ error: "The drill is on already. It falls quiet by itself", raisedAt });
      const usedUp = drills.take(req.ip || "local");
      if (usedUp) return res.status(429).setHeader("retry-after", String(usedUp.retryAfterSecs)).json({ error: "Enough drills for now; try again later", retryAfterSecs: usedUp.retryAfterSecs });
      const done = await relay.raiseAlarm({ stopCardId: alarmDrill.stopCardId, finder, signatureHex });
      cached = null;
      recordSession({ kind: "alarm_drill", label: "The drill of the signature alarm was raised", function: "raise_alarm", contract: alarmDrill.stopCardId, txHash: done.txHash, ledger: done.ledger, cpuInstructions: done.cpuInstructions, detail: `finder=${finder}` });
      return res.status(200).json(done);
    } catch (err) {
      return res.status(502).json({ error: err instanceof Error ? err.message : "The drill did not go through" });
    }
  });
}

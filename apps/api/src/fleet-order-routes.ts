import type { Express, Request, Response } from "express";
import { hash as sha256 } from "@stellar/stellar-sdk";
import { buildPqActionMessage, bytesToHex, generatePqKeypair, hexToBytes, signPqAction } from "@parsec/sdk";
import { z } from "zod";
import { type ServerContext, errText } from "./context.js";
import type { FleetOrder } from "./fleet-run.js";

/** Default pause between two demo lockdowns: 30 seconds. */
export const DEMO_LOCKDOWN_COOLDOWN_MS = 30_000;
/** Live-server default for the automatic restore. */
export const DEMO_AUTO_RESTORE_MS = 60_000;
const MAX_RESTORE_TRIES = 10;

class GuardianNotConfiguredError extends Error {
  constructor() {
    super("PARSEC_FLEET_GUARDIAN_SEED_HEX (or legacy PARSEC_GUARDIAN_SEED_HEX) is not configured on this API");
  }
}

/** One signed order stops all fleet vaults, another one starts them again. */
export function registerFleetOrderRoutes(
  app: Express,
  ctx: ServerContext,
  options: { autoRestoreLockdownMs?: number; demoLockdownCooldownMs?: number; resumeAutoRestore?: boolean }
): { lastOrder: () => FleetOrder | null } {
  const { config, relay, rateLimit, recordSession, invalidateState, webhooks } = ctx;

  // Either a caller-supplied guardian signature (self-hosted operators) or `useDemoGuardian`,
  // which asks this API to sign with its server-held fleet guardian (PARSEC_FLEET_GUARDIAN_SEED_HEX).
  const QdaySignedSchema = z.object({
    publicKeyHex: z.string().regex(/^[0-9a-fA-F]{3904}$/),
    signatureHex: z.string().regex(/^[0-9a-fA-F]{6618}$/),
    nonce: z.string().regex(/^\d+$/),
  });
  const QdayDemoSchema = z.object({ useDemoGuardian: z.literal(true) });

  let lastFleetOrder: FleetOrder | null = null;
  function recordQday(
    result: { txHash: string; ledger?: number; cpuInstructions: number; fleetVaultsLocked: number },
    restore: boolean,
    auto = false
  ) {
    const fn = restore ? "restore_fleet_normal" : "activate_fleet_lockdown";
    lastFleetOrder = { type: restore ? "unfreeze" : "freeze", txHash: result.txHash, ledger: result.ledger ?? null, at: new Date().toISOString() };
    recordSession({
      kind: fn,
      label: `${fn} (ML-DSA-65${auto ? ", demo auto-restore" : ""})`,
      function: fn,
      contract: config.deployment.contracts.fleetManagerId,
      txHash: result.txHash,
      ledger: result.ledger ?? null,
      cpuInstructions: result.cpuInstructions || null,
      detail: `vaults_locked=${result.fleetVaultsLocked}`,
    });
    const vaultCount = config.deployment.fleetSize ?? config.deployment.contracts.treasuryVaults.length;
    webhooks.emit({
      eventType: restore ? "fleet.restored" : "fleet.lockdown_activated",
      source: restore ? "qday-restore" : "qday-lockdown",
      vault: config.deployment.contracts.fleetManagerId,
      vaultName: `Fleet Manager (${vaultCount} vaults)`,
      errorCode: restore ? "NONE" : "#100",
      errorName: restore ? "NONE" : "LockdownError::FleetEmergencyLockdown",
      summary: restore
        ? `Guardian ML-DSA-65 signature restored the normal treasury WASM on all ${vaultCount} fleet vaults.`
        : `Guardian ML-DSA-65 signature activated the CAP-85 kill switch: all ${vaultCount} fleet vaults now reject agent calls with #100.`,
      data: {
        function: fn,
        txHash: result.txHash,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${result.txHash}`,
        cpuInstructions: result.cpuInstructions,
        fleetVaultsLocked: result.fleetVaultsLocked,
      },
    });
  }

  // Shared-demo safeguard: a lockdown signed with the server-held fleet guardian key
  // (PARSEC_FLEET_GUARDIAN_SEED_HEX) is restored by this server after `autoRestoreLockdownMs`, so a
  // later visitor never lands on a frozen fleet. A lockdown signed with any other guardian key is
  // never touched. The server key only ever signs `fleet_lock` and `fleet_rest`, and it is the
  // guardian of parsec-fleet-manager only: the vault custody guardian is a separate offline key.
  const autoRestoreMs = Math.max(0, options.autoRestoreLockdownMs ?? 0);
  const serverGuardianSeedHex = config.fleetGuardianSeedHex ?? null;
  let serverGuardianKp: ReturnType<typeof generatePqKeypair> | null = null;
  const serverGuardian = () => {
    if (!serverGuardianSeedHex) return null;
    serverGuardianKp ??= generatePqKeypair("ml-dsa-65", hexToBytes(serverGuardianSeedHex));
    return serverGuardianKp;
  };
  const serverGuardianPublicKeyHex = () => {
    const kp = serverGuardian();
    return kp ? bytesToHex(kp.publicKey) : null;
  };

  /**
   * Signs `fleet_lock` / `fleet_rest` (and nothing else) with the server-held guardian key. Pass
   * an already-read `state` to reuse its fleet nonce instead of a second RPC read.
   */
  async function signWithServerGuardian(
    restore: boolean,
    state?: Record<string, unknown>
  ): Promise<{ publicKeyHex: string; signatureHex: string; nonce: string }> {
    const kp = serverGuardian();
    const fleetManagerId = config.deployment.contracts.fleetManagerId;
    if (!kp) throw new GuardianNotConfiguredError();
    if (!fleetManagerId) throw new Error("PARSEC_FLEET_MANAGER_ID not configured");
    const live = state ?? (await relay.getState());
    const fleet = live.fleet as { pqNonce?: string } | null | undefined;
    const nonce = BigInt(fleet?.pqNonce ?? "0");
    const msg = buildPqActionMessage({
      networkPassphrase: config.networkPassphrase,
      contractId: fleetManagerId,
      actionTag: restore ? "fleet_rest" : "fleet_lock",
      nonce,
      payloadHash: new Uint8Array(sha256(Buffer.from(restore ? "FLEET_RESTORE" : "FLEET_LOCKDOWN", "utf8"))),
    });
    const signed = signPqAction(kp.secretKey, "ml-dsa-65", msg);
    return { publicKeyHex: bytesToHex(kp.publicKey), signatureHex: signed.signatureHex, nonce: nonce.toString() };
  }
  let restoreFailures = 0;
  let autoRestore: { timer: ReturnType<typeof setTimeout>; restoreAt: number } | null = null;
  let lastAutoRestore: { at: string; txHash: string | null; error: string | null } | null = null;

  function cancelAutoRestore() {
    if (autoRestore) clearTimeout(autoRestore.timer);
    autoRestore = null;
  }

  // Shared-demo anti-griefing: a `{ useDemoGuardian: true }` lockdown is refused while the fleet
  // is already locked (HTTP 409, the pending auto-restore is left untouched) and for
  // `demoCooldownMs` after any restore completes (HTTP 429), so one visitor cannot keep the
  // shared fleet frozen. Caller-signed lockdowns (self-hosted operators) skip both checks.
  const demoCooldownMs = Math.max(
    0,
    options.demoLockdownCooldownMs ?? config.demoLockdownCooldownMs ?? DEMO_LOCKDOWN_COOLDOWN_MS
  );
  let lastRestoreCompletedAt: number | null = null;
  let demoLockInFlight = false;

  function markRestoreCompleted() {
    lastRestoreCompletedAt = Date.now();
  }

  function demoCooldownRemainingMs(): number {
    if (demoCooldownMs <= 0 || lastRestoreCompletedAt === null) return 0;
    return Math.max(0, lastRestoreCompletedAt + demoCooldownMs - Date.now());
  }

  const pendingRestoreAt = () => (autoRestore ? new Date(autoRestore.restoreAt).toISOString() : null);

  function autoRestoreStatus() {
    const cooldownMs = demoCooldownRemainingMs();
    return {
      enabled: autoRestoreMs > 0,
      delayMs: autoRestoreMs,
      scheduled: autoRestore !== null,
      restoreAt: pendingRestoreAt(),
      lastRun: lastAutoRestore,
      demoLockdownCooldownMs: demoCooldownMs,
      cooldownActive: cooldownMs > 0,
      cooldownUntil: cooldownMs > 0 ? new Date(Date.now() + cooldownMs).toISOString() : null,
    };
  }

  async function runAutoRestore() {
    autoRestore = null;
    try {
      const fleetManagerId = config.deployment.contracts.fleetManagerId;
      const state = await relay.getState();
      const fleet = state.fleet as { lockdownActive?: boolean; pqNonce?: string } | null | undefined;
      if (!fleetManagerId || !fleet?.lockdownActive) {
        lastAutoRestore = { at: new Date().toISOString(), txHash: null, error: null };
        return;
      }
      const signed = await signWithServerGuardian(true, state);
      const result = await relay.qdayLockdown({ ...signed, restore: true }).finally(invalidateState);
      markRestoreCompleted();
      recordQday(result, true, true);
      lastAutoRestore = { at: new Date().toISOString(), txHash: result.txHash, error: null };
      restoreFailures = 0;
    } catch (err) {
      lastAutoRestore = { at: new Date().toISOString(), txHash: null, error: errText(err) };
      restoreFailures += 1;
      console.error(`[parsec-api] the fleet could not be restored (try ${restoreFailures}): ${errText(err)}`);
      if (restoreFailures < MAX_RESTORE_TRIES) scheduleRestore();
    }
  }

  function scheduleRestore(): string {
    const restoreAt = Date.now() + autoRestoreMs;
    const timer = setTimeout(() => void runAutoRestore(), autoRestoreMs);
    // Never keep a process (or a test runner) alive just for the safeguard.
    timer.unref?.();
    autoRestore = { timer, restoreAt };
    return new Date(restoreAt).toISOString();
  }

  /**
   * Returns the ISO restore time when a server-guardian lockdown is scheduled for auto-restore.
   * An already pending timer is kept as is: a repeated lockdown never pushes `restoreAt` out.
   */
  function maybeScheduleAutoRestore(publicKeyHex: string): string | null {
    const serverPk = serverGuardianPublicKeyHex();
    if (autoRestoreMs <= 0 || !serverPk || publicKeyHex.toLowerCase() !== serverPk) return null;
    if (autoRestore) return pendingRestoreAt();
    return scheduleRestore();
  }

  /** The timer dies with the process. A fleet that is still stopped after a restart gets a new one. */
  if (options.resumeAutoRestore && autoRestoreMs > 0 && serverGuardian()) {
    void relay
      .getState()
      .then((state) => {
        if ((state.fleet as { lockdownActive?: boolean } | null | undefined)?.lockdownActive && !autoRestore) scheduleRestore();
      })
      .catch((err: unknown) => console.warn(`[parsec-api] the fleet state could not be read at start: ${errText(err)}`));
  }

  type QdayPayload = { publicKeyHex: string; signatureHex: string; nonce: string };
  type QdayResolved =
    | { ok: true; payload: QdayPayload; serverSigned: boolean }
    | { ok: false; status: number; error: string; extra?: Record<string, unknown> };

  /**
   * Resolves the signed guardian payload from the body, or a 400/409/429/503 error. For a demo
   * lockdown it first enforces the cooldown and refuses an already locked fleet.
   */
  async function resolveQdayPayload(body: unknown, restore: boolean): Promise<QdayResolved> {
    if (QdayDemoSchema.safeParse(body).success) {
      if (!serverGuardian()) {
        return {
          ok: false,
          status: 503,
          error: "useDemoGuardian requires PARSEC_FLEET_GUARDIAN_SEED_HEX (or legacy PARSEC_GUARDIAN_SEED_HEX) on this API; send a caller-signed publicKeyHex, signatureHex and nonce instead",
        };
      }
      if (restore) return { ok: true, payload: await signWithServerGuardian(true), serverSigned: true };

      const cooldownMs = demoCooldownRemainingMs();
      if (cooldownMs > 0) {
        const retryAfterSecs = Math.ceil(cooldownMs / 1000);
        return {
          ok: false,
          status: 429,
          error: `The shared demo fleet was restored recently; the demo lockdown can run again in ${retryAfterSecs}s`,
          extra: { code: "LockdownCooldownActive", retryAfterSecs },
        };
      }
      const state = await relay.getState();
      const fleet = state.fleet as { lockdownActive?: boolean } | null | undefined;
      if (fleet?.lockdownActive) {
        return {
          ok: false,
          status: 409,
          error: "Fleet is already in lockdown",
          extra: { code: "FleetAlreadyLocked", restoreAt: pendingRestoreAt() },
        };
      }
      return { ok: true, payload: await signWithServerGuardian(false, state), serverSigned: true };
    }
    const parsed = QdaySignedSchema.safeParse(body);
    if (!parsed.success) {
      return {
        ok: false,
        status: 400,
        error: "Expected { useDemoGuardian: true } or a 1952-byte ML-DSA-65 publicKeyHex, 3309-byte signatureHex, and integer nonce",
      };
    }
    return { ok: true, payload: parsed.data, serverSigned: false };
  }

  function sendQdayError(res: Response, resolved: Extract<QdayResolved, { ok: false }>) {
    const retryAfterSecs = resolved.extra?.retryAfterSecs;
    if (typeof retryAfterSecs === "number") res.setHeader("Retry-After", String(retryAfterSecs));
    return res.status(resolved.status).json({ error: resolved.error, ...resolved.extra });
  }

  async function handleQdayLockdown(req: Request, res: Response) {
    const demo = QdayDemoSchema.safeParse(req.body).success;
    if (demo && demoLockInFlight) {
      // A concurrent demo lockdown is being submitted right now; treat it as already locked.
      return res.status(409).json({
        error: "Fleet is already in lockdown",
        code: "FleetAlreadyLocked",
        restoreAt: pendingRestoreAt(),
      });
    }
    if (demo) demoLockInFlight = true;
    try {
      const resolved = await resolveQdayPayload(req.body, false);
      if (!resolved.ok) return sendQdayError(res, resolved);
      const result = await relay.qdayLockdown({ ...resolved.payload, restore: false }).finally(invalidateState);
      recordQday(result, false);
      const autoRestoreAt = maybeScheduleAutoRestore(resolved.payload.publicKeyHex);
      return res.status(200).json({ ...result, signedBy: resolved.serverSigned ? "server-guardian" : "caller", autoRestoreAt });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Q-Day lockdown failed",
      });
    } finally {
      if (demo) demoLockInFlight = false;
    }
  }

  async function handleQdayRestore(req: Request, res: Response) {
    try {
      const resolved = await resolveQdayPayload(req.body, true);
      if (!resolved.ok) return sendQdayError(res, resolved);
      const result = await relay.qdayLockdown({ ...resolved.payload, restore: true }).finally(invalidateState);
      cancelAutoRestore();
      markRestoreCompleted();
      recordQday(result, true);
      return res.status(200).json({
        ...result,
        signedBy: resolved.serverSigned ? "server-guardian" : "caller",
        demoLockdownCooldownSecs: Math.ceil(demoCooldownRemainingMs() / 1000),
      });
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Q-Day restore failed",
      });
    }
  }

  app.post("/api/qday/lockdown", rateLimit, handleQdayLockdown);
  app.post("/api/qday/restore", rateLimit, handleQdayRestore);
  // Original paths, kept for existing clients.
  app.post("/api/demo/qday-lockdown", rateLimit, handleQdayLockdown);
  app.post("/api/demo/qday-restore", rateLimit, handleQdayRestore);

  /**
   * Whether the API can sign the shared demo lockdown itself (never exposes a key), plus the key
   * separation between the fleet lockdown guardian (server-held) and the vault custody guardian
   * (offline, never on the hosted API).
   */
  app.get("/api/qday/guardian", (_req, res) => {
    const kp = serverGuardian();
    const dep = config.deployment;
    const pin = (v: string | undefined) => (v && /^[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : null);
    const fleetGuardianPkHashHex = pin(dep.fleetGuardianPkHashHex) ?? (kp ? kp.pkHashHex : null);
    const vaultGuardianPkHashHex = pin(dep.vaultGuardianPkHashHex) ?? pin(dep.guardianPkHashHex);
    const vaultGuardianOnServer = Boolean(config.vaultGuardianSeedHex);
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      serverGuardianConfigured: kp !== null,
      paramSet: kp ? 65 : null,
      pkHashHex: kp ? kp.pkHashHex : null,
      keySeparation:
        fleetGuardianPkHashHex !== null &&
        vaultGuardianPkHashHex !== null &&
        fleetGuardianPkHashHex !== vaultGuardianPkHashHex,
      fleetGuardianPkHashHex,
      vaultGuardianPkHashHex,
      vaultGuardianOnServer,
      scope: ["activate_fleet_lockdown", "restore_fleet_normal"],
      neverSigns: ["pq_rotate_guardian", "pq_withdraw", "propose_fleet_upgrade", "propose_lockdown_code", "pq_set_alarm"],
      autoRestoreMs,
      demoLockdownCooldownMs: demoCooldownMs,
    });
  });
  app.get("/api/demo/qday-auto-restore", (_req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json(autoRestoreStatus());
  });

  return { lastOrder: () => lastFleetOrder };
}

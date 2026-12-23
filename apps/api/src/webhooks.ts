import crypto from "node:crypto";
import { WEBHOOK_SIGNATURE_HEADER } from "@parsec/sdk";

export { WEBHOOK_SIGNATURE_HEADER };

/** Maximum number of signed events kept in memory and returned by `GET /api/webhooks/events`. */
export const MAX_WEBHOOK_EVENTS = 50;
/** Shortest `PARSEC_WEBHOOK_SECRET` accepted; anything shorter falls back to an ephemeral key. */
export const MIN_WEBHOOK_SECRET_LENGTH = 32;
const FINGERPRINT_CONTEXT = "parsec-webhook-key-fingerprint/v1:";
const SIGNATURE_RE = /^sha256=([0-9a-f]{64})$/i;

export type WebhookEventType =
  | "policy.cap_exceeded"
  | "policy.recipient_not_allowlisted"
  | "policy.spend_blocked"
  | "oracle.guard_tripped"
  | "fleet.lockdown_blocked"
  | "fleet.lockdown_activated"
  | "fleet.restored";

export type WebhookSource = "simulate-spend" | "agent-spend" | "redteam" | "qday-lockdown" | "qday-restore" | "test";

/** The signed JSON body of a webhook. `payloadJson` is exactly `JSON.stringify(WebhookPayload)`. */
export interface WebhookPayload {
  id: string;
  eventType: WebhookEventType;
  timestamp: string;
  network: string;
  source: WebhookSource;
  test: boolean;
  vault: string;
  vaultName: string;
  errorCode: string;
  errorName: string;
  summary: string;
  data: Record<string, unknown>;
}

export interface WebhookEvent {
  id: string;
  eventType: WebhookEventType;
  timestamp: string;
  source: WebhookSource;
  test: boolean;
  vault: string;
  vaultName: string;
  errorCode: string;
  errorName: string;
  summary: string;
  /** Exact bytes that were signed. Verify against these, not a re-serialized copy. */
  payloadJson: string;
  /** Value of the `X-Parsec-Signature-256` header: `sha256=<hex>`. */
  signatureHeader: string;
}

export type WebhookEventInput = Omit<WebhookPayload, "id" | "timestamp" | "network" | "test"> & {
  test?: boolean;
};

export interface WebhookVerifyResult {
  valid: boolean;
  reason: string;
  keyFingerprint: string;
}

/**
 * Maps a decoded contract error to a webhook event type. Names come from `decodeContractError`,
 * for example `TreasuryError::PerTxCapExceeded`.
 */
export function classifyBlockedSpend(errorName: string): WebhookEventType {
  if (/(PerTxCapExceeded|DailyCapExceeded|UsdCapExceeded)$/.test(errorName)) return "policy.cap_exceeded";
  if (/RecipientNotAllowlisted$/.test(errorName)) return "policy.recipient_not_allowlisted";
  if (/FleetEmergencyLockdown$/.test(errorName)) return "fleet.lockdown_blocked";
  if (/^GuardError::|OracleCheckFailed$/.test(errorName)) return "oracle.guard_tripped";
  return "policy.spend_blocked";
}

/** `ContractError #13` becomes `#13`; other codes pass through unchanged. */
export function shortErrorCode(errorCode: string): string {
  const m = /#(\d+)$/.exec(errorCode);
  return m ? `#${m[1]}` : errorCode;
}

/**
 * HMAC-SHA256 webhook signer. The key comes from `PARSEC_WEBHOOK_SECRET` (at least 32 chars)
 * or is generated per process. Only a one-way fingerprint of the key is ever exposed.
 */
export class WebhookSigner {
  readonly keySource: "env" | "ephemeral";
  readonly keyFingerprint: string;
  readonly createdAt: string;
  private readonly key: Buffer;

  constructor(secret?: string) {
    if (secret && secret.length >= MIN_WEBHOOK_SECRET_LENGTH) {
      this.key = Buffer.from(secret, "utf8");
      this.keySource = "env";
    } else {
      this.key = crypto.randomBytes(32);
      this.keySource = "ephemeral";
    }
    this.keyFingerprint = `sha256:${crypto
      .createHash("sha256")
      .update(FINGERPRINT_CONTEXT)
      .update(this.key)
      .digest("hex")
      .slice(0, 32)}`;
    this.createdAt = new Date().toISOString();
  }

  /** Returns the `sha256=<hex>` header value for the exact UTF-8 bytes of `payloadJson`. */
  sign(payloadJson: string): string {
    return `sha256=${crypto.createHmac("sha256", this.key).update(payloadJson, "utf8").digest("hex")}`;
  }

  /** Constant-time verification of a `sha256=<hex>` header against `payloadJson`. */
  verify(payloadJson: string, signatureHeader: string): WebhookVerifyResult {
    const m = SIGNATURE_RE.exec(signatureHeader.trim());
    if (!m) {
      return { valid: false, reason: "signatureHeader must look like sha256=<64 hex chars>", keyFingerprint: this.keyFingerprint };
    }
    const expected = crypto.createHmac("sha256", this.key).update(payloadJson, "utf8").digest();
    const given = Buffer.from(m[1]!.toLowerCase(), "hex");
    const valid = given.length === expected.length && crypto.timingSafeEqual(given, expected);
    return {
      valid,
      reason: valid
        ? "HMAC-SHA256 matches the signing key"
        : "HMAC-SHA256 mismatch: the payload or the signature was modified, or it was signed by a different key",
      keyFingerprint: this.keyFingerprint,
    };
  }
}

/** In-memory, newest-first log of signed webhook events for this API process. */
export class WebhookLog {
  private readonly events: WebhookEvent[] = [];

  constructor(
    readonly signer: WebhookSigner,
    private readonly network: string,
    private readonly maxEvents = MAX_WEBHOOK_EVENTS
  ) {}

  emit(input: WebhookEventInput): WebhookEvent {
    const payload: WebhookPayload = {
      id: `evt_${crypto.randomBytes(12).toString("hex")}`,
      eventType: input.eventType,
      timestamp: new Date().toISOString(),
      network: this.network,
      source: input.source,
      test: input.test ?? false,
      vault: input.vault,
      vaultName: input.vaultName,
      errorCode: input.errorCode,
      errorName: input.errorName,
      summary: input.summary,
      data: input.data,
    };
    const payloadJson = JSON.stringify(payload);
    const event: WebhookEvent = {
      id: payload.id,
      eventType: payload.eventType,
      timestamp: payload.timestamp,
      source: payload.source,
      test: payload.test,
      vault: payload.vault,
      vaultName: payload.vaultName,
      errorCode: payload.errorCode,
      errorName: payload.errorName,
      summary: payload.summary,
      payloadJson,
      signatureHeader: this.signer.sign(payloadJson),
    };
    this.events.unshift(event);
    if (this.events.length > this.maxEvents) this.events.length = this.maxEvents;
    return event;
  }

  list(): WebhookEvent[] {
    return [...this.events];
  }

  /** Public verification metadata; never includes the key itself. */
  metadata(origin: string) {
    return {
      algorithm: "HMAC-SHA256",
      header: WEBHOOK_SIGNATURE_HEADER,
      signatureFormat: "sha256=<hex of HMAC-SHA256(key, payloadJson UTF-8 bytes)>",
      signedContent: "payloadJson, byte for byte (do not re-serialize before verifying)",
      keySource: this.signer.keySource,
      keyFingerprint: this.signer.keyFingerprint,
      keyCreatedAt: this.signer.createdAt,
      verifyUrl: `${origin}/api/webhooks/verify`,
      testUrl: `${origin}/api/webhooks/test`,
      maxEvents: this.maxEvents,
      comparison: "crypto.timingSafeEqual",
    };
  }
}

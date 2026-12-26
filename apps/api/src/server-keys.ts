import { createHash, hkdfSync } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { bytesToHex, ed25519PublicKeyFromSeed, hexToBytes } from "@parsec/sdk";

/**
 * Every hot key the API needs, derived from its one server secret (`PARSEC_FEE_PAYER_SECRET`).
 *
 * HKDF-SHA256 gives each role an unrelated key: knowing one of them reveals neither the others nor
 * the secret they come from. The host then stores one secret instead of four that can drift apart.
 * The vault guardian key is never derived here; it stays offline. The one exception is the vault
 * whose agent key is public (`open-key.ts`): this server hands out its next key by itself.
 */
export type ServerKeyRole =
  | "mpp-channel"
  | "x402-agent"
  | "model-caller"
  | `fleet-agent-${number}`
  | "open-key-guardian"
  | "open-key-refusals"
  | "open-key-own-tests"
  | "lifetimes"
  | "auto-stop-cards"
  | `sender-${number}`
  | `open-key-${number}`;

export function deriveServerSeed(feePayerSecret: string, role: ServerKeyRole): Uint8Array {
  const ikm = StrKey.decodeEd25519SecretSeed(feePayerSecret);
  return new Uint8Array(hkdfSync("sha256", ikm, "parsec-server-keys-v1", role, 32));
}

export function deriveServerKeypair(feePayerSecret: string, role: ServerKeyRole): Keypair {
  return Keypair.fromRawEd25519Seed(Buffer.from(deriveServerSeed(feePayerSecret, role)));
}

/** The configured channel seed when it signs for `commitmentPkHex`, else the derived one when that does, else null. */
export function selectChannelSeed(params: { configuredHex: string; feePayerSecret: string; commitmentPkHex: string | null }): Uint8Array | null {
  const candidates: Uint8Array[] = [];
  if (/^[0-9a-fA-F]{64}$/.test(params.configuredHex)) candidates.push(hexToBytes(params.configuredHex));
  if (StrKey.isValidEd25519SecretSeed(params.feePayerSecret)) candidates.push(deriveServerSeed(params.feePayerSecret, "mpp-channel"));
  if (!params.commitmentPkHex) return candidates[0] ?? null;
  const want = params.commitmentPkHex.toLowerCase();
  return candidates.find((seed) => bytesToHex(ed25519PublicKeyFromSeed(seed)) === want) ?? null;
}

/** The agent key registered on the live vault: the derived one, else `PARSEC_AGENT_SECRET`; undefined when neither is registered. */
export function selectAgentSecret(params: { configured?: string; feePayerSecret: string; registered: Array<string | undefined> }): string | undefined {
  const candidates: string[] = [];
  if (StrKey.isValidEd25519SecretSeed(params.feePayerSecret)) candidates.push(deriveServerKeypair(params.feePayerSecret, "x402-agent").secret());
  if (params.configured && StrKey.isValidEd25519SecretSeed(params.configured)) candidates.push(params.configured);
  return candidates.find((secret) => params.registered.includes(Keypair.fromSecret(secret).publicKey()));
}

/** `Authorization` value for the model gateway (services/model): an Ed25519 signature over the time and the body hash. */
export function signModelRequest(feePayerSecret: string, body: string, nowSecs = Math.floor(Date.now() / 1000)): string {
  const digest = createHash("sha256").update(body, "utf8").digest("hex");
  const sig = deriveServerKeypair(feePayerSecret, "model-caller").sign(Buffer.from(`parsec-model-v1\n${nowSecs}\n${digest}`, "utf8"));
  return `Parsec-Signature ${nowSecs}.${Buffer.from(sig).toString("hex")}`;
}

import { ed25519 } from "@noble/curves/ed25519.js";
import { p256 } from "@noble/curves/nist.js";
import { ALARM_SENTENCE, DRILL_SENTENCE, sha256Text } from "./alarm.js";
import { bytesToHex } from "./pq-payloads.js";

/** The first count whose hash is a point of the curve, and that point. */
function firstPoint(method: string, sentence: string, pointOf: (hash: Uint8Array) => Uint8Array): { hex: string; count: number } {
  let problem: unknown;
  for (let count = 0; count < 256; count++) {
    const hash = sha256Text(`${sentence}:${method}:${count}`);
    try {
      return { hex: bytesToHex(pointOf(hash)), count };
    } catch (e) {
      // Not a point: about every second hash is none.
      problem = e;
    }
  }
  throw new Error(`No point of ${method} in 256 hashes`, { cause: problem });
}

/** The two keys of the alarm, made again from the sentence. No private key is in between, so nobody has one. */
export function nobodysKeys(sentence = ALARM_SENTENCE) {
  return {
    ed25519: firstPoint("ed25519", sentence, (h) => ed25519.Point.fromBytes(h).multiply(8n).toBytes()),
    p256: firstPoint("p256", sentence, (h) => {
      const point = p256.Point.fromBytes(new Uint8Array([2, ...h]));
      point.assertValidity();
      return point.toBytes(false);
    }),
  };
}

/** The P-256 key of a drill, whose private key is the hash of a public sentence. */
export const drillP256Hex = () => bytesToHex(p256.getPublicKey(sha256Text(DRILL_SENTENCE), false));

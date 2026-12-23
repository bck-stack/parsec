import { ml_dsa44, ml_dsa65, ml_dsa87 } from "@noble/post-quantum/ml-dsa.js";
import { hash as sha256 } from "@stellar/stellar-sdk";
import {
  PARSEC_MLDSA_CONTEXT,
  PQ_SIZES,
  bytesToHex,
  type PqAlgorithm,
  type PqKeypair,
  type PqSignResult,
} from "./pq-payloads.js";

// ML-DSA key generation, signing and verification (FIPS 204, context `parsec/v1`). Everything
// else (sizes, byte helpers, commitments, payload hashes) lives in ./pq-payloads.js.
export * from "./pq-payloads.js";

function getDsa(alg: PqAlgorithm) {
  switch (alg) {
    case "ml-dsa-44":
      return ml_dsa44;
    case "ml-dsa-65":
      return ml_dsa65;
    case "ml-dsa-87":
      return ml_dsa87;
  }
}

export function generatePqKeypair(alg: PqAlgorithm, seed32?: Uint8Array): PqKeypair {
  if (seed32 !== undefined && seed32.length !== 32) {
    throw new Error(`Expected 32-byte seed, got ${seed32.length}`);
  }
  const dsa = getDsa(alg);
  const { publicKey, secretKey } = seed32 ? dsa.keygen(seed32) : dsa.keygen();
  const pkHash = new Uint8Array(sha256(Buffer.from(publicKey)));
  return {
    alg,
    publicKey,
    secretKey,
    pkHash,
    pkHashHex: bytesToHex(pkHash),
  };
}

export function signPqAction(
  secretKey: Uint8Array,
  alg: PqAlgorithm,
  message: Uint8Array
): PqSignResult {
  const dsa = getDsa(alg);
  const t0 = performance.now();
  const signature = dsa.sign(message, secretKey, { context: PARSEC_MLDSA_CONTEXT });
  const durationMs = Number((performance.now() - t0).toFixed(2));
  return {
    alg,
    signature,
    signatureHex: bytesToHex(signature),
    durationMs,
  };
}

export function verifyPqAction(
  signature: Uint8Array,
  publicKey: Uint8Array,
  alg: PqAlgorithm,
  message: Uint8Array
): boolean {
  const dsa = getDsa(alg);
  const sizes = PQ_SIZES[alg];
  if (!dsa || !sizes || signature.length !== sizes.sigBytes || publicKey.length !== sizes.pkBytes) {
    // Cross-parameter-set inputs (e.g. an ML-DSA-44 signature checked as ML-DSA-65) never verify.
    return false;
  }
  try {
    return dsa.verify(signature, message, publicKey, { context: PARSEC_MLDSA_CONTEXT });
  } catch {
    return false;
  }
}

import { StrKey, hash as sha256 } from "@stellar/stellar-sdk";
import {
  PQ_SIZES,
  type PqAlgorithm,
  type PqKeypair,
  buildPqActionMessage,
  bytesToHex,
  signPqAction,
} from "./pq.js";
import { buildAgentPolicyScVal, type AgentPolicyInput } from "./stellar.js";

/** All three NIST FIPS 204 parameter sets supported by the Parsec contracts. */
export const PQ_ALGORITHMS: readonly PqAlgorithm[] = ["ml-dsa-44", "ml-dsa-65", "ml-dsa-87"];

/**
 * On-chain size of a `PqKeyCommitment` (`param_set: u32` + `pk_hash: BytesN<32>`).
 * The raw ML-DSA public key is never stored; only this commitment lives in contract storage.
 */
export const PQ_KEY_COMMITMENT_BYTES = 4 + 32;

export interface PqStorageFootprint {
  alg: PqAlgorithm;
  paramSet: 44 | 65 | 87;
  nistCategory: number;
  pkBytes: number;
  sigBytes: number;
  commitmentBytes: number;
  savedBytes: number;
  /** Share of storage avoided by storing the commitment instead of the raw key, rounded to 0.1%. */
  savedPct: number;
}

/** Storage rent math for one parameter set: raw public key bytes vs the 36-byte commitment. */
export function pqStorageFootprint(alg: PqAlgorithm): PqStorageFootprint {
  const sizes = PQ_SIZES[alg];
  if (!sizes) {
    throw new Error(`Unknown ML-DSA parameter set: ${String(alg)}`);
  }
  const savedBytes = sizes.pkBytes - PQ_KEY_COMMITMENT_BYTES;
  return {
    alg,
    paramSet: sizes.paramSet,
    nistCategory: sizes.nistCategory,
    pkBytes: sizes.pkBytes,
    sigBytes: sizes.sigBytes,
    commitmentBytes: PQ_KEY_COMMITMENT_BYTES,
    savedBytes,
    savedPct: Math.round((savedBytes / sizes.pkBytes) * 1000) / 10,
  };
}

export type SplitPresetId = "conservative" | "cold-heavy" | "active";

export interface SplitPreset {
  id: SplitPresetId;
  label: string;
  coldBps: number;
  reserveBps: number;
  hotBps: number;
}

/** Bucket split presets for `deploy_fleet_vault(default_split: SplitRule)`, as cold/reserve/hot. */
export const SPLIT_PRESETS: Record<SplitPresetId, SplitPreset> = {
  conservative: { id: "conservative", label: "70/20/10 Conservative", coldBps: 7000, reserveBps: 2000, hotBps: 1000 },
  "cold-heavy": { id: "cold-heavy", label: "80/10/10 Cold-Heavy", coldBps: 8000, reserveBps: 1000, hotBps: 1000 },
  active: { id: "active", label: "50/20/30 Active", coldBps: 5000, reserveBps: 2000, hotBps: 3000 },
};

/** Converts a decimal USD amount (up to 7 decimals) to the contract's `*_usd_cap_e7` integer. */
export function usdToE7(usd: string | number): bigint {
  const text = typeof usd === "number" ? usd.toFixed(7) : usd.trim();
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(text);
  if (!m) {
    throw new Error(`Invalid USD amount: "${String(usd)}" (use digits with up to 7 decimals)`);
  }
  const whole = BigInt(m[1] ?? "0");
  const frac = BigInt((m[2] ?? "").padEnd(7, "0"));
  return whole * 10_000_000n + frac;
}

function isStellarAddress(addr: string): boolean {
  return StrKey.isValidEd25519PublicKey(addr) || StrKey.isValidContract(addr);
}

export interface PolicyBuilderInput {
  alg: PqAlgorithm;
  perTxUsd: string;
  dailyUsd: string;
  cooldownSecs: string | number;
  splitPreset: SplitPresetId;
  /** Agent address the policy authorizes (`AgentPolicy.agent`). */
  agent: string;
  /** Single allowlisted recipient (`G...` or `C...`). */
  recipient: string;
  /** Target treasury vault (`C...`) whose guardian must equal the generated commitment. */
  vaultId: string;
  /** Guardian nonce on the target vault (0 for a freshly deployed vault). */
  nonce: string | number | bigint;
  /** `AgentPolicy.expires_at` as unix seconds. */
  expiresAt: bigint;
  networkPassphrase: string;
}

export interface ValidatedPolicy {
  policy: AgentPolicyInput;
  split: SplitPreset;
  nonce: bigint;
}

/** Validates builder input at the trust boundary and returns the typed `AgentPolicy` fields. */
export function validatePolicyBuilderInput(input: PolicyBuilderInput): ValidatedPolicy {
  if (!PQ_SIZES[input.alg]) {
    throw new Error(`Unknown ML-DSA parameter set: ${String(input.alg)}`);
  }
  const perTx = usdToE7(input.perTxUsd);
  const daily = usdToE7(input.dailyUsd);
  if (perTx <= 0n) {
    throw new Error("Per-tx USD cap must be greater than 0.");
  }
  if (daily < perTx) {
    throw new Error("Daily USD cap must be at least the per-tx USD cap.");
  }
  const cooldownText = String(input.cooldownSecs).trim();
  if (!/^\d+$/.test(cooldownText) || Number(cooldownText) > 86_400) {
    throw new Error("Velocity cooldown must be a whole number of seconds between 0 and 86,400.");
  }
  if (!isStellarAddress(input.agent.trim())) {
    throw new Error("Agent must be a valid G... or C... address.");
  }
  if (!isStellarAddress(input.recipient.trim())) {
    throw new Error("Allowlisted recipient must be a valid G... or C... address.");
  }
  if (!StrKey.isValidContract(input.vaultId.trim())) {
    throw new Error("Target vault must be a valid C... contract ID.");
  }
  const nonceText = String(input.nonce).trim();
  if (!/^\d+$/.test(nonceText) || BigInt(nonceText) > 0xffff_ffff_ffff_ffffn) {
    throw new Error("Nonce must be an unsigned 64-bit integer.");
  }
  const split = SPLIT_PRESETS[input.splitPreset];
  if (!split) {
    throw new Error(`Unknown split preset: ${String(input.splitPreset)}`);
  }
  return {
    policy: {
      agent: input.agent.trim(),
      dailyUsdCapE7: daily,
      perTxUsdCapE7: perTx,
      minIntervalSecs: BigInt(cooldownText),
      allowlist: [input.recipient.trim()],
      expiresAt: input.expiresAt,
      revoked: false,
    },
    split,
    nonce: BigInt(nonceText),
  };
}

/** `AgentPolicy` in the JSON shape accepted by `stellar contract invoke -- --policy '<json>'`. */
export function agentPolicyToCliJson(policy: AgentPolicyInput) {
  return {
    agent: policy.agent,
    allowlist: policy.allowlist,
    daily_usd_cap_e7: policy.dailyUsdCapE7.toString(),
    expires_at: Number(policy.expiresAt),
    min_interval_secs: Number(policy.minIntervalSecs),
    per_tx_usd_cap_e7: policy.perTxUsdCapE7.toString(),
    revoked: policy.revoked,
  };
}

export interface PolicyExport {
  /** Contents of `parsec-policy.json`. Never contains the seed or secret key. */
  config: Record<string, unknown>;
  /** Ready-to-run `stellar contract invoke ... pq_set_agent_policy` command. */
  invokeCommand: string;
  payloadHashHex: string;
  signatureBytes: number;
  signMs: number;
}

/**
 * Signs `pq_set_agent_policy` with a guardian keypair and builds the exportable config plus the
 * exact CLI command. The signed payload is `sha256(AgentPolicy XDR)` under action tag `set_agent`,
 * identical to `parsec-treasury::pq_set_agent_policy`.
 */
export function buildPolicyExport(
  input: PolicyBuilderInput,
  keypair: PqKeypair,
  generatedAt: Date = new Date()
): PolicyExport {
  if (keypair.alg !== input.alg) {
    throw new Error(`Keypair is ${keypair.alg} but the builder selected ${input.alg}.`);
  }
  const { policy, split, nonce } = validatePolicyBuilderInput(input);
  const vaultId = input.vaultId.trim();
  const policyScVal = buildAgentPolicyScVal(policy);
  const payloadHash = new Uint8Array(sha256(Buffer.from(policyScVal.toXDR())));
  const message = buildPqActionMessage({
    networkPassphrase: input.networkPassphrase,
    contractId: vaultId,
    actionTag: "set_agent",
    nonce,
    payloadHash,
  });
  const signed = signPqAction(keypair.secretKey, keypair.alg, message);
  const footprint = pqStorageFootprint(keypair.alg);
  const policyJson = agentPolicyToCliJson(policy);
  const pqSigJson = { public_key: bytesToHex(keypair.publicKey), signature: signed.signatureHex };

  const invokeCommand = [
    `stellar contract invoke --id ${vaultId} --network testnet --source-account <FEE_PAYER_ALIAS> --`,
    "pq_set_agent_policy",
    `--policy '${JSON.stringify(policyJson)}'`,
    `--nonce ${nonce.toString()}`,
    `--pq_sig '${JSON.stringify(pqSigJson)}'`,
  ].join(" ");

  const config: Record<string, unknown> = {
    schema: "parsec-policy/v1",
    network: "testnet",
    networkPassphrase: input.networkPassphrase,
    generatedAt: generatedAt.toISOString(),
    guardian: {
      algorithm: keypair.alg,
      nistCategory: footprint.nistCategory,
      publicKeyBytes: footprint.pkBytes,
      signatureBytes: signed.signature.length,
      commitment: { param_set: footprint.paramSet, pk_hash: keypair.pkHashHex },
      commitmentBytes: footprint.commitmentBytes,
      storageRentSavedPct: footprint.savedPct,
      publicKeyHex: pqSigJson.public_key,
      secret: "Not exported. The 32-byte seed was generated with crypto.getRandomValues and never left this browser.",
    },
    defaultSplit: {
      preset: split.label,
      cold_bps: split.coldBps,
      reserve_bps: split.reserveBps,
      hot_bps: split.hotBps,
      usage: "default_split argument for parsec-fleet-manager deploy_fleet_vault",
    },
    agentPolicy: policyJson,
    pqSetAgentPolicy: {
      vaultId,
      nonce: nonce.toString(),
      actionTag: "set_agent",
      payloadHashHex: bytesToHex(payloadHash),
      signatureHex: signed.signatureHex,
      note: "Accepted only by a vault whose guardian PqKeyCommitment equals guardian.commitment, at this nonce.",
    },
  };

  return {
    config,
    invokeCommand,
    payloadHashHex: bytesToHex(payloadHash),
    signatureBytes: signed.signature.length,
    signMs: signed.durationMs,
  };
}

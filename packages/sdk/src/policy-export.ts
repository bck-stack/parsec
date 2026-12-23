import { hash as sha256 } from "@stellar/stellar-sdk";
import { type PqKeypair, buildPqActionMessage, bytesToHex, signPqAction } from "./pq.js";
import { type PolicyBuilderInput, agentPolicyToCliJson, pqStorageFootprint, validatePolicyBuilderInput } from "./policy.js";
import { buildAgentPolicyScVal } from "./stellar.js";

// `buildPolicyExport` signs with ML-DSA, so it lives apart from the signing-free policy helpers
// in ./policy.js (which browser bundles load statically).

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

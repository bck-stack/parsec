import { Address, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { type BucketName, bucketToU32, buildPqActionMessage, buildPqWithdrawPayloadHash } from "./pq-payloads.js";
import { type AgentPolicyInput, buildAgentPolicyScVal } from "./stellar.js";

/**
 * What the owner of a self-service vault can order after it exists. Each order is one guardian
 * signature over the vault, its next nonce and the exact arguments; whoever submits it can change
 * nothing.
 */
export type VaultAction =
  | { type: "freeze" }
  | { type: "unfreeze" }
  | { type: "set_limits"; policy: AgentPolicyInput }
  | { type: "withdraw"; to: string; tokenId: string; bucket: BucketName; amountStroops: bigint };

export interface VaultActionCall {
  /** Contract entry point. */
  method: string;
  /** Arguments before the nonce and the signature, which every guardian entry point takes last. */
  args: xdr.ScVal[];
  /** Bytes the guardian key signs. */
  message: Uint8Array;
}

const sha256 = (bytes: Uint8Array | Buffer) => new Uint8Array(hash(Buffer.from(bytes)));

/** The contract call and the message to sign for `action` at `nonce`. Browser and API build it alike. */
export function buildVaultAction(params: { networkPassphrase: string; contractId: string; nonce: bigint; action: VaultAction }): VaultActionCall {
  const { action, ...at } = params;
  const call = (method: string, actionTag: string, args: xdr.ScVal[], payloadHash: Uint8Array): VaultActionCall => ({
    method,
    args,
    message: buildPqActionMessage({ ...at, actionTag, payloadHash }),
  });
  switch (action.type) {
    case "freeze":
      return call("pq_activate_lockdown", "lockdown", [], sha256(Buffer.from("LOCKDOWN_ON")));
    case "unfreeze":
      return call("pq_lift_lockdown", "unlock", [], sha256(Buffer.from("LOCKDOWN_OFF")));
    case "set_limits": {
      const policy = buildAgentPolicyScVal(action.policy);
      return call("pq_set_agent_policy", "set_agent", [policy], sha256(Buffer.from(policy.toXDR())));
    }
    case "withdraw":
      return call(
        "pq_withdraw",
        "withdraw",
        [
          Address.fromString(action.to).toScVal(),
          Address.fromString(action.tokenId).toScVal(),
          xdr.ScVal.scvU32(bucketToU32(action.bucket)),
          nativeToScVal(action.amountStroops, { type: "i128" }),
        ],
        buildPqWithdrawPayloadHash({ recipient: action.to, tokenId: action.tokenId, bucket: action.bucket, amountStroops: action.amountStroops })
      );
  }
}

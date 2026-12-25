/**
 * On-chain registration of the keys the hosted API derives from its server secret
 * (apps/api/src/server-keys.ts): the live agent on its fleet vault, the fleet agents and the MPP
 * channel signer.
 */
import { buildAgentPolicyScVal, buildPqActionMessage, buildPqKeyCommitmentScValStruct, buildPqSignatureScVal, signPqAction } from "../../packages/sdk/dist/index.js";

/** Guardian-signed AgentPolicy for `agent` on `vaultId`: by default $1 per payment and $5 per day, one year. `payee` is one address or a list. */
export async function registerAgent({ sdk, invoke, client, vaultKp, networkPassphrase, vaultId, agent, payee, perTxUsdCapE7 = 10_000_000n }) {
  const { hash, nativeToScVal } = sdk;
  const policy = buildAgentPolicyScVal({
    agent,
    dailyUsdCapE7: 50_000_000n,
    perTxUsdCapE7,
    minIntervalSecs: 0n,
    allowlist: [payee].flat(),
    expiresAt: BigInt(Math.floor(Date.now() / 1000)) + 86_400n * 365n,
    revoked: false,
    keySigns: true,
  });
  const nonce = BigInt(await client.readContractView(vaultId, "get_nonce"));
  const message = buildPqActionMessage({
    networkPassphrase,
    contractId: vaultId,
    actionTag: "set_agent",
    nonce,
    payloadHash: new Uint8Array(hash(Buffer.from(policy.toXDR()))),
  });
  const { signature } = signPqAction(vaultKp.secretKey, "ml-dsa-65", message);
  return invoke(vaultId, "pq_set_agent_policy", [policy, nativeToScVal(nonce, { type: "u64" }), buildPqSignatureScVal(vaultKp.publicKey, signature)]);
}

/** Opens a 10 XLM channel whose vouchers verify against `commitmentPk` and pay `recipientMuxed`. */
export async function openChannel({ sdk, invoke, vaultKp, channelId, sponsor, recipientMuxed, xlmSacId, commitmentPk }) {
  const { Address, nativeToScVal, scValToNative, xdr } = sdk;
  const opened = await invoke(channelId, "open_channel", [
    Address.fromString(sponsor).toScVal(),
    Address.fromString(recipientMuxed).toScVal(),
    Address.fromString(xlmSacId).toScVal(),
    xdr.ScVal.scvBytes(Buffer.from(commitmentPk)),
    buildPqKeyCommitmentScValStruct("ml-dsa-65", vaultKp.pkHash),
    nativeToScVal(100_000_000n, { type: "i128" }),
    nativeToScVal("XLM", { type: "symbol" }),
    nativeToScVal(50_000_000n, { type: "i128" }),
    nativeToScVal(10, { type: "u32" }),
  ]);
  return { ...opened, id: String(scValToNative(opened.res.returnValue)) };
}

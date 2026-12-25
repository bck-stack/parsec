import { Account, Address, Keypair, StrKey, rpc, scValToNative } from "@stellar/stellar-sdk";
import { contractCall, invokeAs } from "./invoke.js";
import { withRpcRetry } from "./rpc-retry.js";
import { type AgentPolicyInput, buildAgentPolicyScVal } from "./stellar.js";

/** What an agent gives a helper out of its own budget. */
export interface HelperBudget {
  /** Account of the helper's key. */
  helper: string;
  perTxUsd: number;
  dailyUsd: number;
  /** Unix seconds. Not later than the agent's own policy. */
  expiresAt: bigint;
  /** Who the helper may pay. Without it, everybody the agent may pay. */
  allowlist?: string[];
  /** Takes the budget back. */
  end?: boolean;
}

const e7 = (usd: number) => BigInt(Math.round(usd * 1e7));

/**
 * An agent shares its own budget with a helper (`set_helper`). The agent signs alone; its owner is not
 * asked, because the contract lets nothing through that the agent could not pay itself. Every payment
 * of the helper counts against both, and the helper stops together with the agent.
 *
 * The agent's account sends the transaction and pays its fee, so it has to exist on the network.
 */
export async function setHelper(params: {
  vaultId: string;
  agentSecret: string;
  budget: HelperBudget;
  rpcUrl: string;
  networkPassphrase: string;
}): Promise<{ txHash: string; policy: AgentPolicyInput }> {
  const { vaultId, budget, networkPassphrase } = params;
  const agent = Keypair.fromSecret(params.agentSecret);
  if (!StrKey.isValidEd25519PublicKey(budget.helper)) throw new Error("The helper has to be a G... account");
  const server = withRpcRetry(new rpc.Server(params.rpcUrl));
  const agentArg = Address.fromString(agent.publicKey()).toScVal();
  const read = await server.simulateTransaction(contractCall(new Account(agent.publicKey(), "0"), networkPassphrase, { contract: vaultId, method: "get_agent_policy", args: [agentArg] }));
  if (rpc.Api.isSimulationError(read) || !read.result) throw new Error("The wallet could not be read");
  const own = scValToNative(read.result.retval) as { allowlist: string[]; key_signs: boolean } | null;
  if (!own) throw new Error(`${agent.publicKey()} is not registered on wallet ${vaultId}`);
  const policy: AgentPolicyInput = {
    agent: budget.helper,
    perTxUsdCapE7: e7(budget.perTxUsd),
    dailyUsdCapE7: e7(budget.dailyUsd),
    minIntervalSecs: 0n,
    allowlist: budget.allowlist ?? own.allowlist.map(String),
    expiresAt: budget.expiresAt,
    revoked: budget.end ?? false,
    keySigns: own.key_signs,
  };

  const { txHash } = await invokeAs(server, agent, networkPassphrase, { contract: vaultId, method: "set_helper", args: [agentArg, buildAgentPolicyScVal(policy)], errors: "TreasuryError" });
  return { txHash, policy };
}

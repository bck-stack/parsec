import { Account, Address, Keypair, Operation, StrKey, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { withRpcRetry } from "./rpc-retry.js";
import { type AgentPolicyInput, buildAgentPolicyScVal, contractErrorCodeFromEvents, decodeContractError } from "./stellar.js";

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

const FEE = "1000000";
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
  const call = (from: Account, method: string, args: xdr.ScVal[]) =>
    new TransactionBuilder(from, { fee: FEE, networkPassphrase }).addOperation(Operation.invokeContractFunction({ contract: vaultId, function: method, args })).setTimeout(60).build();

  const read = await server.simulateTransaction(call(new Account(agent.publicKey(), "0"), "get_agent_policy", [agentArg]));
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

  const tx = call(await server.getAccount(agent.publicKey()), "set_helper", [agentArg, buildAgentPolicyScVal(policy)]);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const code = contractErrorCodeFromEvents(sim.events);
    const refused = code === undefined ? null : decodeContractError(code, "TreasuryError");
    throw new Error(refused ? `The wallet refused it: ${refused.qualifiedName} (#${refused.code})` : String(sim.error).split("\n")[0]);
  }
  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(agent);
  const sent = await server.sendTransaction(ready);
  if (sent.status === "ERROR") throw new Error("The network did not take the transaction");
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`Transaction ${sent.hash} ended as ${done.status}`);
  return { txHash: sent.hash, policy };
}

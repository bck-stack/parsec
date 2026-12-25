import { type Account, type Keypair, Operation, TransactionBuilder, rpc, type xdr } from "@stellar/stellar-sdk";
import { type ParsecErrorDomain, contractErrorCodeFromEvents, decodeContractError } from "./stellar.js";

const FEE = "1000000";

export const contractCall = (from: Account, networkPassphrase: string, call: { contract: string; method: string; args: xdr.ScVal[] }) =>
  new TransactionBuilder(from, { fee: FEE, networkPassphrase }).addOperation(Operation.invokeContractFunction({ contract: call.contract, function: call.method, args: call.args })).setTimeout(60).build();

/** One contract call that `from` signs, sends and pays for. A refusal is thrown with the contract's own error name. */
export async function invokeAs(
  server: rpc.Server,
  from: Keypair,
  networkPassphrase: string,
  call: { contract: string; method: string; args: xdr.ScVal[]; errors: ParsecErrorDomain }
): Promise<{ txHash: string }> {
  const tx = contractCall(await server.getAccount(from.publicKey()), networkPassphrase, call);
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const code = contractErrorCodeFromEvents(sim.events);
    const refused = code === undefined ? null : decodeContractError(code, call.errors);
    throw new Error(refused ? `The contract refused it: ${refused.qualifiedName} (#${refused.code})` : String(sim.error).split("\n")[0]);
  }
  const ready = rpc.assembleTransaction(tx, sim).build();
  ready.sign(from);
  const sent = await server.sendTransaction(ready);
  if (sent.status === "ERROR") throw new Error("The network did not take the transaction");
  const done = await server.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new Error(`Transaction ${sent.hash} ended as ${done.status}`);
  return { txHash: sent.hash };
}

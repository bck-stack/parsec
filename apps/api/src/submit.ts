import { type Keypair, type Transaction, TransactionBuilder, type rpc, type xdr } from "@stellar/stellar-sdk";
import { sendSigned, withFreshSequence } from "@parsec/sdk";

const INCLUSION_FEE_STROOPS = 100_000n;
const POLL_ATTEMPTS = 30;

/** The first operation of a transaction, with the authorizations it carries. */
export const firstOperation = (tx: Transaction): xdr.Operation =>
  (tx.toEnvelope() as unknown as { v1: { tx: { operations: xdr.Operation[] } } }).v1.tx.operations[0]!;

/** The ledger entries and resources of a simulated transaction. */
export const sorobanDataOf = (tx: Transaction): xdr.SorobanTransactionData => {
  const data = (tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData?: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
  if (!data) throw new Error("the payment carries no Soroban resources");
  return data;
};

/** Sends an operation that is already authorized. `payer` pays the fee and is the source of the transaction. */
export async function submitOperation(params: {
  server: rpc.Server;
  payer: Keypair;
  networkPassphrase: string;
  operation: xdr.Operation;
  data: xdr.SorobanTransactionData;
}): Promise<{ hash: string; final: rpc.Api.GetTransactionResponse }> {
  const { server, payer, networkPassphrase, operation, data } = params;
  const { hash } = await withFreshSequence(async () => {
    const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: INCLUSION_FEE_STROOPS.toString(), networkPassphrase })
      .addOperation(operation)
      .setSorobanData(data)
      .setTimeout(60)
      .build();
    tx.sign(payer);
    return sendSigned(server, tx);
  });
  let final = await server.getTransaction(hash);
  for (let i = 0; i < POLL_ATTEMPTS && final.status === "NOT_FOUND"; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    final = await server.getTransaction(hash);
  }
  return { hash, final };
}

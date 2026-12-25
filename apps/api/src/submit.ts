import { type Keypair, type SorobanDataBuilder, type Transaction, TransactionBuilder, type rpc, xdr } from "@stellar/stellar-sdk";
import { confirmSigned, sendSigned, withFreshSequence } from "@parsec/sdk";

const INCLUSION_FEE_STROOPS = 100_000n;
/** Stroops on top of the simulated resource fee, for reading one more entry. */
const EXTRA_ENTRY_FEE = 20_000n;

/** The first operation of a transaction, with the authorizations it carries. */
export const firstOperation = (tx: Transaction): xdr.Operation =>
  (tx.toEnvelope() as unknown as { v1: { tx: { operations: xdr.Operation[] } } }).v1.tx.operations[0]!;

/** The ledger entries and resources of a simulated transaction. */
export const sorobanDataOf = (tx: Transaction): xdr.SorobanTransactionData => {
  const data = (tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData?: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
  if (!data) throw new Error("the payment carries no Soroban resources");
  return data;
};

/**
 * Adds the freeze image to what the transaction may read. A freeze can reach the ledger while a payment
 * is on its way: the vault then runs that image, and without its code in the footprint the network
 * stops the call before the contract can answer #100.
 */
export function alsoReadCode(data: SorobanDataBuilder, wasmHash: string): SorobanDataBuilder {
  const code = xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(wasmHash, "hex") }));
  if (data.getReadOnly().some((k) => k.toXDR("base64") === code.toXDR("base64"))) return data;
  const fee = BigInt(data.build().resourceFee);
  return data.setReadOnly([...data.getReadOnly(), code]).setResourceFee(fee + EXTRA_ENTRY_FEE);
}

/** Sends an operation that is already authorized. `payer` pays the fee and is the source of the transaction. */
export async function submitOperation(params: {
  server: rpc.Server;
  payer: Keypair;
  networkPassphrase: string;
  operation: xdr.Operation;
  data: xdr.SorobanTransactionData;
}): Promise<{ hash: string; final: rpc.Api.GetTransactionResponse }> {
  const { server, payer, networkPassphrase, operation, data } = params;
  const { hash, tx } = await withFreshSequence(async () => {
    const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: INCLUSION_FEE_STROOPS.toString(), networkPassphrase })
      .addOperation(operation)
      .setSorobanData(data)
      .setTimeout(60)
      .build();
    tx.sign(payer);
    return { ...(await sendSigned(server, tx)), tx };
  });
  return { hash, final: await confirmSigned(server, tx) };
}

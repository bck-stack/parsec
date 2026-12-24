import { Address, Keypair, Networks, SorobanDataBuilder, type Transaction, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { sendSigned, withRpcRetry } from "@parsec/sdk";
import { readRefusal } from "./x402.js";

/**
 * Puts a payment the vault refuses on the ledger.
 *
 * A simulation already tells the agent "no", and wallets normally stop there. That leaves nothing a
 * stranger can check, so the same signed payment is sent anyway: `__check_auth` runs in a real
 * transaction, returns the same error, and the transaction is recorded as FAILED with its hash.
 *
 * A failed simulation does not return the ledger entries the check reads. They are the same as for a
 * payment that passes, so the footprint comes from the last payment of that vault that did, plus the
 * nonce of the refused authorization.
 */
export interface LedgerRefusal {
  txHash: string;
  explorerUrl: string;
  /** Contract error found in the diagnostic events of the failed transaction, when the node kept them. */
  errorCode: number | null;
}

export interface RefusalRecorder {
  /** Keeps the footprint and resources of a payment that passed enforcing simulation. */
  remember(vaultId: string, transactionXdr: string): void;
  /** `probe` builds a small payment the vault allows; it is simulated for its footprint and never sent. */
  record(params: { vaultId: string; transactionXdr: string; probe: () => Promise<string | null> }): Promise<LedgerRefusal | null>;
}

const INCLUSION_FEE_STROOPS = 100_000n;
const POLL_ATTEMPTS = 30;
/** Vaults whose footprint is kept; the oldest goes first. */
const REMEMBERED_VAULTS = 500;

const sorobanDataOf = (tx: Transaction): xdr.SorobanTransactionData => {
  const data = (tx.toEnvelope() as unknown as { v1: { tx: { ext: { sorobanData?: xdr.SorobanTransactionData } } } }).v1.tx.ext.sorobanData;
  if (!data) throw new Error("the payment carries no Soroban resources");
  return data;
};

/** Nonce of the vault's auth entry. */
const authNonceOf = (tx: Transaction): xdr.Int64 => {
  const { auth } = tx.operations[0] as unknown as { auth: Array<{ credentials: { addressWithDelegates: { addressCredentials: { nonce: xdr.Int64 } } } }> };
  return auth[0]!.credentials.addressWithDelegates.addressCredentials.nonce;
};

/** The entry the host writes so that an authorization is used once. */
const nonceKey = (vaultId: string, nonce: xdr.Int64): xdr.LedgerKey =>
  xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(vaultId).toScAddress(),
      key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce })),
      durability: xdr.ContractDataDurability.temporary,
    })
  );

export function createRefusalRecorder(opts: {
  feePayerSecret: string;
  rpcUrl: string;
  networkPassphrase: string;
  submit: <T>(job: () => Promise<T>) => Promise<T>;
}): RefusalRecorder {
  const payer = Keypair.fromSecret(opts.feePayerSecret);
  const server = withRpcRetry(new rpc.Server(opts.rpcUrl));
  const passed = new Map<string, string>();
  const parse = (x: string) => TransactionBuilder.fromXDR(x, opts.networkPassphrase) as Transaction;
  const network = opts.networkPassphrase === Networks.TESTNET ? "testnet" : "public";

  return {
    remember(vaultId, transactionXdr) {
      passed.delete(vaultId);
      passed.set(vaultId, sorobanDataOf(parse(transactionXdr)).toXDR("base64"));
      if (passed.size > REMEMBERED_VAULTS) passed.delete(passed.keys().next().value!);
    },
    async record({ vaultId, transactionXdr, probe }) {
      if (!passed.has(vaultId)) {
        const probed = await probe();
        if (!probed) return null;
        this.remember(vaultId, probed);
      }
      const refused = parse(transactionXdr);
      const op = (refused.toEnvelope() as unknown as { v1: { tx: { operations: xdr.Operation[] } } }).v1.tx.operations[0]!;
      const good = new SorobanDataBuilder(passed.get(vaultId)!);
      const data = good.setReadWrite([...good.getReadWrite(), nonceKey(vaultId, authNonceOf(refused))]).build();

      return opts.submit(async () => {
        const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), {
          fee: INCLUSION_FEE_STROOPS.toString(),
          networkPassphrase: opts.networkPassphrase,
        })
          .addOperation(op)
          .setSorobanData(data)
          .setTimeout(60)
          .build();
        tx.sign(payer);
        const { hash } = await sendSigned(server, tx);
        let final = await server.getTransaction(hash);
        for (let i = 0; i < POLL_ATTEMPTS && final.status === "NOT_FOUND"; i++) {
          await new Promise((r) => setTimeout(r, 1000));
          final = await server.getTransaction(hash);
        }
        if (final.status !== "FAILED") return null;
        const events = (final as { diagnosticEventsXdr?: xdr.DiagnosticEvent[] }).diagnosticEventsXdr ?? [];
        return {
          txHash: hash,
          explorerUrl: `https://stellar.expert/explorer/${network}/tx/${hash}`,
          errorCode: readRefusal(events, vaultId).vaultErrorCode,
        };
      });
    },
  };
}

import { Account, Address, Contract, Keypair, Networks, SorobanDataBuilder, type Transaction, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { paymentOwnKeys, readRefusal, withRpcRetry } from "@parsec/sdk";
import { alsoReadCode, firstOperation, sorobanDataOf, submitOperation } from "./submit.js";

/**
 * Puts a payment the vault refuses on the ledger.
 *
 * A simulation already tells the agent "no", and wallets normally stop there. That leaves nothing a
 * stranger can check, so the same signed payment is sent anyway: `__check_auth` runs in a real
 * transaction, returns the same error, and the transaction is recorded as FAILED with its hash.
 *
 * A failed simulation does not return the ledger entries the check reads. They are the same as for a
 * payment that passes, so the footprint comes from the last payment of that vault that did, in the
 * same token, plus the nonce of the refused authorization and the two entries that belong to one
 * payment only (`paymentOwnKeys`). When the limits of the agent are hidden, the vault also asks another
 * contract, so what that one reads for this payee is added.
 */
export interface LedgerRefusal {
  txHash: string;
  explorerUrl: string;
  ledger: number;
  /** Contract error found in the diagnostic events of the failed transaction, when the node kept them. */
  errorCode: number | null;
}

export interface RefusalRecorder {
  /** Keeps the footprint and resources of a payment that passed enforcing simulation. */
  remember(vaultId: string, transactionXdr: string): void;
  /** `probe` builds a small payment the vault allows; it is simulated for its footprint and never sent. */
  record(params: { vaultId: string; agent: string; transactionXdr: string; probe: () => Promise<string | null> }): Promise<LedgerRefusal | null>;
}

/** Footprints that are kept, one per vault and token; the oldest goes first. */
const REMEMBERED_VAULTS = 500;

/** Nonce of the vault's auth entry. */
const authNonceOf = (tx: Transaction): xdr.Int64 => {
  const { auth } = tx.operations[0] as unknown as { auth: Array<{ credentials: { address: { nonce: xdr.Int64 } } }> };
  return auth[0]!.credentials.address.nonce;
};

/** Token, recipient and amount of the transfer in `tx`. */
const transferOf = (tx: Transaction): { asset: string; payTo: string; amount: bigint } => {
  const op = tx.operations[0] as unknown as { func: { value: { contractAddress: xdr.ScAddress; args: xdr.ScVal[] } } };
  const { contractAddress, args } = op.func.value;
  return { asset: Address.fromScAddress(contractAddress).toString(), payTo: Address.fromScVal(args[1]!).toString(), amount: scValToNative(args[2]!) as bigint };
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

/** What the vault's question about hidden limits reads for `payTo`. Null when the limits are public. */
async function hiddenLimitsReads(p: { server: rpc.Server; payer: string; networkPassphrase: string; vaultId: string; agent: string; payTo: string }): Promise<SorobanDataBuilder | null> {
  const view = async (contractId: string, method: string, ...args: xdr.ScVal[]) => {
    const tx = new TransactionBuilder(new Account(p.payer, "0"), { fee: "100", networkPassphrase: p.networkPassphrase })
      .addOperation(new Contract(contractId).call(method, ...args))
      .setTimeout(30)
      .build();
    const sim = await p.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`${method}: ${sim.error.split("\n")[0]}`);
    return sim;
  };
  const policy = scValToNative((await view(p.vaultId, "get_agent_policy", Address.fromString(p.agent).toScVal())).result!.retval) as { hidden?: [string, string?, Uint8Array?] } | null;
  const [kind, contractId, root] = policy?.hidden ?? ["No"];
  if (kind !== "Yes" || !contractId || !root) return null;
  return (await view(contractId, "limits", xdr.ScVal.scvBytes(Buffer.from(root)), Address.fromString(p.payTo).toScVal())).transactionData;
}

/** Lets a transaction also read what `more` reads, with the resources for it. */
function alsoRead(data: SorobanDataBuilder, more: SorobanDataBuilder): SorobanDataBuilder {
  const [a, b] = [data.build(), more.build()];
  const listed = new Set([...data.getReadOnly(), ...data.getReadWrite()].map((k) => k.toXDR("base64")));
  const added = [...more.getReadOnly(), ...more.getReadWrite()].filter((k) => !listed.has(k.toXDR("base64")));
  if (added.length === 0) return data;
  return data
    .setReadOnly([...data.getReadOnly(), ...added])
    .setResources(a.resources.instructions + b.resources.instructions, a.resources.diskReadBytes + b.resources.diskReadBytes, a.resources.writeBytes + b.resources.writeBytes)
    .setResourceFee(BigInt(a.resourceFee) + BigInt(b.resourceFee));
}

export function createRefusalRecorder(opts: {
  feePayerSecret: string;
  rpcUrl: string;
  networkPassphrase: string;
  /** Runs `job` with the account that sends it; without one it is the account of `feePayerSecret`. */
  submit: <T>(job: (sender?: Keypair) => Promise<T>) => Promise<T>;
  /** For fleet vaults: the code they run during a freeze, so that a frozen one can answer too. */
  lockdownWasmHash?: string;
}): RefusalRecorder {
  const payer = Keypair.fromSecret(opts.feePayerSecret);
  const server = withRpcRetry(new rpc.Server(opts.rpcUrl));
  const passed = new Map<string, string>();
  const parse = (x: string) => TransactionBuilder.fromXDR(x, opts.networkPassphrase) as Transaction;
  const network = opts.networkPassphrase === Networks.TESTNET ? "testnet" : "public";

  return {
    remember(vaultId, transactionXdr) {
      const tx = parse(transactionXdr);
      const key = `${vaultId}:${transferOf(tx).asset}`;
      passed.delete(key);
      passed.set(key, sorobanDataOf(tx).toXDR("base64"));
      if (passed.size > REMEMBERED_VAULTS) passed.delete(passed.keys().next().value!);
    },
    async record({ vaultId, agent, transactionXdr, probe }) {
      const refused = parse(transactionXdr);
      const transfer = transferOf(refused);
      const key = `${vaultId}:${transfer.asset}`;
      if (!passed.has(key)) {
        const probed = await probe();
        if (!probed) return null;
        this.remember(vaultId, probed);
        if (!passed.has(key)) return null;
      }
      const hidden = await hiddenLimitsReads({ server, payer: payer.publicKey(), networkPassphrase: opts.networkPassphrase, vaultId, agent, payTo: transfer.payTo });
      const remembered = new SorobanDataBuilder(passed.get(key)!);
      const good = hidden ? alsoRead(remembered, hidden) : remembered;
      const listed = new Set([...good.getReadOnly(), ...good.getReadWrite()].map((k) => k.toXDR("base64")));
      const own = paymentOwnKeys({ vaultId, agent, ...transfer }).filter((k) => !listed.has(k.toXDR("base64")));
      // A payment that passed its simulation and was refused later is the remembered one itself, and the network takes no key twice.
      const nonce = nonceKey(vaultId, authNonceOf(refused));
      const data = (opts.lockdownWasmHash ? alsoReadCode(good, opts.lockdownWasmHash) : good)
        .setReadOnly([...good.getReadOnly(), ...own])
        .setReadWrite([...good.getReadWrite(), ...(listed.has(nonce.toXDR("base64")) ? [] : [nonce])])
        .build();

      return opts.submit(async (sender = payer) => {
        const { hash, final } = await submitOperation({ server, payer: sender, networkPassphrase: opts.networkPassphrase, operation: firstOperation(refused), data });
        if (final.status !== "FAILED") return null;
        const events = (final as { diagnosticEventsXdr?: xdr.DiagnosticEvent[] }).diagnosticEventsXdr ?? [];
        const errorCode = readRefusal(events, vaultId).vaultErrorCode;
        // The owner has changed what the check reads since that payment, so the next refusal looks again.
        if (errorCode === null) passed.delete(key);
        return { txHash: hash, ledger: final.ledger, explorerUrl: `https://stellar.expert/explorer/${network}/tx/${hash}`, errorCode };
      });
    },
  };
}

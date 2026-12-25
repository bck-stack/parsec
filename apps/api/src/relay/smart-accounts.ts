import { Address, Operation, SorobanDataBuilder, TransactionBuilder, hash as sha256, rpc, xdr } from "@stellar/stellar-sdk";
import { type AccountCall, type AccountRefusal, type AccountSigner, addRuleCall, computeDeployedContractId, hexToBytes, readAccountRefusal, signerScVal, transferCall } from "@parsec/sdk";
import { persistentKeysOf } from "../lifetime.js";
import { submitOperation } from "../submit.js";
import { explorerTxUrl } from "./fee-payer.js";
import type { AccountCallAnswer, SmartAccountOpening } from "./types.js";
import { CUSTOM_VAULT_DEPOSIT_STROOPS, Wallets } from "./wallets.js";

/** The visitor's authorizations name what they allow, not what it costs. No call of these needs a tenth of this. */
const MAX_RESOURCE_FEE = 50_000_000n;
/** Footprints of payments that passed, one per account; the oldest goes first. */
const REMEMBERED_ACCOUNTS = 500;
const AGENT_RULE = "agent";

const struct = (fields: Record<string, xdr.ScVal>) =>
  xdr.ScVal.scvMap(Object.entries(fields).map(([k, val]) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val })));
const address = (a: string) => Address.fromString(a).toScVal();
const bytes = (hex: string) => xdr.ScVal.scvBytes(Buffer.from(hexToBytes(hex)));
const keyId = (k: xdr.LedgerKey) => k.toXDR("base64");
const isNonce = (k: xdr.LedgerKey) => k.type === "contractData" && k.contractData.key.type === "scvLedgerKeyNonce";

/** The entries the host writes so that each of these authorizations is used once. */
const nonceKeys = (auth: xdr.SorobanAuthorizationEntry[]): xdr.LedgerKey[] =>
  auth.flatMap(({ credentials }) =>
    credentials.type === "sorobanCredentialsAddress"
      ? [
          xdr.LedgerKey.contractData(
            new xdr.LedgerKeyContractData({
              contract: credentials.address.address,
              key: xdr.ScVal.scvLedgerKeyNonce(new xdr.ScNonceKey({ nonce: credentials.address.nonce })),
              durability: xdr.ContractDataDurability.temporary,
            })
          ),
        ]
      : []
  );

type Simulated = { ok: true; data: xdr.SorobanTransactionData } | { ok: false; refusal: AccountRefusal | null; error: string };

/**
 * Calls of smart accounts built with OpenZeppelin's code. Their owner or agent has signed them; this
 * server only pays the network fee, and it never sees a key.
 */
export abstract class SmartAccounts extends Wallets {
  private readonly passed = new Map<string, xdr.SorobanTransactionData>();

  /** One call as it is, or several in one transaction through `parsec-batch`. */
  private operationOf(sponsor: string, calls: AccountCall[], auth: xdr.SorobanAuthorizationEntry[], open?: { wasmHash: string; salt: string; args: xdr.ScVal[] }): xdr.Operation {
    if (calls.length === 1 && !open) return Operation.invokeContractFunction({ contract: calls[0]!.contract, function: calls[0]!.method, args: calls[0]!.args, auth });
    const { batchId } = this.cfg.deployment.contracts;
    if (!batchId) throw new Error("This deployment has no batch contract");
    const deploys = xdr.ScVal.scvVec(open ? [struct({ args: xdr.ScVal.scvVec(open.args), salt: bytes(open.salt), wasm_hash: bytes(open.wasmHash) })] : []);
    const list = xdr.ScVal.scvVec(calls.map((c) => struct({ args: xdr.ScVal.scvVec(c.args), contract: address(c.contract), function: xdr.ScVal.scvSymbol(c.method) })));
    const creates = open
      ? [
          new xdr.SorobanAuthorizedInvocation({
            function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeCreateContractV2HostFn(
              new xdr.CreateContractArgsV2({
                contractIdPreimage: xdr.ContractIdPreimage.contractIdPreimageFromAddress(
                  new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(sponsor).toScAddress(), salt: Buffer.from(open.salt, "hex") })
                ),
                executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(open.wasmHash, "hex")),
                constructorArgs: open.args,
              })
            ),
            subInvocations: [],
          }),
        ]
      : [];
    // All that the fee payer agrees to: running this exact list, and the one new contract in it.
    const own = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(batchId).toScAddress(),
            functionName: "run",
            args: [xdr.ScVal.scvBytes(sha256(xdr.ScVal.scvVec([deploys, list]).toXDR()))],
          })
        ),
        subInvocations: creates,
      }),
    });
    return Operation.invokeContractFunction({ contract: batchId, function: "run", args: [address(sponsor), deploys, list], auth: [own, ...auth] });
  }

  private async tryOperation(sponsor: string, accountId: string, operation: xdr.Operation): Promise<Simulated> {
    const { usdPolicyId, stopCardId } = this.cfg.deployment.contracts;
    const tx = new TransactionBuilder(await this.rpcClient.server.getAccount(sponsor), { fee: "100", networkPassphrase: this.cfg.networkPassphrase }).addOperation(operation).setTimeout(60).build();
    const sim = await this.rpcClient.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return { ok: false, refusal: readAccountRefusal(sim.events, { accountId, usdPolicyId, stopCardId }), error: String(sim.error).split("\n")[0]! };
    const data = sim.transactionData.build();
    if (BigInt(data.resourceFee) > MAX_RESOURCE_FEE) throw new Error("This call costs more than the fee payer spends on one");
    return { ok: true, data };
  }

  private async sendOperation(operation: xdr.Operation, data: xdr.SorobanTransactionData) {
    const sent = await this.withFeePayer(async () =>
      submitOperation({ server: this.rpcClient.server, payer: await this.getSponsorKeypair(), networkPassphrase: this.cfg.networkPassphrase, operation, data })
    );
    if (sent.final.status === "SUCCESS") this.keepAlive(persistentKeysOf(data));
    return sent;
  }

  /** A new account: rule 0 belongs to the visitor's key, rule 1 to the agent's, with nothing that holds it back. */
  public async openSmartAccount(p: SmartAccountOpening): Promise<{ contractId: string; txHash: string; explorerUrl: string }> {
    const { smartAccountVerifierId } = this.cfg.deployment.contracts;
    const { smartAccount } = this.cfg.deployment.wasmHashes;
    if (!smartAccountVerifierId || !smartAccount) throw new Error("This deployment cannot open such accounts");
    const sponsor = (await this.getSponsorKeypair()).publicKey();
    const contractId = computeDeployedContractId({ deployer: sponsor, salt: hexToBytes(p.saltHex), networkPassphrase: this.cfg.networkPassphrase });
    const signer = (publicKeyHex: string): AccountSigner => ({ kind: "key", verifier: smartAccountVerifierId, publicKeyHex });
    const operation = this.operationOf(sponsor, [addRuleCall(contractId, { name: AGENT_RULE, signers: [signer(p.agentKeyHex)], policies: [] })], p.auth, {
      wasmHash: smartAccount,
      salt: p.saltHex,
      args: [xdr.ScVal.scvString("owner"), xdr.ScVal.scvVec([signerScVal(signer(p.ownerKeyHex))]), xdr.ScVal.scvMap([])],
    });
    const tried = await this.tryOperation(sponsor, contractId, operation);
    if (!tried.ok) throw new Error(`The account was not opened: ${tried.refusal?.qualifiedName ?? tried.error}`);
    // Friendbot pays contracts too, so the test money rarely comes from the fee payer.
    const [{ hash, final }] = await Promise.all([this.sendOperation(operation, tried.data), this.fundContract(contractId)]);
    if (final.status !== "SUCCESS") throw new Error(`Transaction ${hash} ended with status ${final.status}`);
    return { contractId, txHash: hash, explorerUrl: explorerTxUrl(hash) };
  }

  private async fundContract(contractId: string): Promise<void> {
    const base = (this.cfg.friendbotUrl || "https://friendbot.stellar.org").replace(/\/+$/, "");
    const res = await fetch(`${base}/?addr=${encodeURIComponent(contractId)}`, { signal: AbortSignal.timeout(20_000) }).catch(() => null);
    if (res?.ok) return;
    console.warn(`[parsec-api] Friendbot gave ${contractId} nothing (${res ? `HTTP ${res.status}` : "no answer"}); the fee payer does`);
    const from = (await this.getSponsorKeypair()).publicKey();
    await this.submitContractTx(this.cfg.deployment.contracts.xlmSacId, "transfer", transferCall("", from, contractId, CUSTOM_VAULT_DEPOSIT_STROOPS).args, "Test XLM for a smart account");
  }

  /**
   * Calls that an account makes, already authorized. A refused payment goes on the ledger as a failed
   * transaction: a simulation says no without naming what it read, so the footprint is the one of a
   * payment that passed, or of `probe`, a small one that is only simulated.
   */
  public async callAsSmartAccount(p: { accountId: string; calls: AccountCall[]; auth: xdr.SorobanAuthorizationEntry[]; probe?: { call: AccountCall; auth: xdr.SorobanAuthorizationEntry[] } }): Promise<AccountCallAnswer> {
    const { accountId, calls, auth, probe } = p;
    if ([...auth, ...(probe?.auth ?? [])].some((a) => a.credentials.type !== "sorobanCredentialsAddress")) throw new Error("Each authorization has to name who signed it");
    const sponsor = (await this.getSponsorKeypair()).publicKey();
    const operation = this.operationOf(sponsor, calls, auth);
    const isPayment = calls.length === 1 && calls[0]!.method === "transfer";
    const tried = await this.tryOperation(sponsor, accountId, operation);
    if (tried.ok) {
      const { hash, final } = await this.sendOperation(operation, tried.data);
      if (final.status !== "SUCCESS") throw new Error(`Transaction ${hash} ended with status ${final.status}`);
      if (isPayment) this.remember(accountId, tried.data);
      else this.passed.delete(accountId);
      return { status: "done", txHash: hash, explorerUrl: explorerTxUrl(hash), ledger: final.ledger };
    }
    const refused = { status: "refused" as const, refusal: tried.refusal, error: tried.error };
    if (!isPayment || !tried.refusal) return { ...refused, txHash: null, explorerUrl: null };
    if (!this.passed.has(accountId) && probe) {
      const small = await this.tryOperation(sponsor, accountId, this.operationOf(sponsor, [probe.call], probe.auth));
      if (small.ok) this.remember(accountId, small.data);
    }
    const like = this.passed.get(accountId);
    if (!like) return { ...refused, txHash: null, explorerUrl: null };
    const data = new SorobanDataBuilder(like);
    const own = nonceKeys(auth);
    const { hash, final } = await this.sendOperation(operation, data.setReadWrite([...data.getReadWrite().filter((k) => !isNonce(k)), ...own]).build());
    if (final.status !== "FAILED") throw new Error(`Transaction ${hash} was to be refused and ended with status ${final.status}`);
    const { usdPolicyId, stopCardId } = this.cfg.deployment.contracts;
    const said = readAccountRefusal((final as { diagnosticEventsXdr?: unknown }).diagnosticEventsXdr, { accountId, usdPolicyId, stopCardId });
    // The owner has changed what the account reads since that payment, so the next refusal looks again.
    if (!said) this.passed.delete(accountId);
    return { ...refused, refusal: said ?? tried.refusal, txHash: hash, explorerUrl: explorerTxUrl(hash) };
  }

  private remember(accountId: string, data: xdr.SorobanTransactionData): void {
    this.passed.delete(accountId);
    this.passed.set(accountId, data);
    if (this.passed.size > REMEMBERED_ACCOUNTS) this.passed.delete(this.passed.keys().next().value!);
  }
}

import { randomBytes } from "node:crypto";
import { Address, type Keypair, Operation, SorobanDataBuilder, TransactionBuilder, authorizeEntry, hash as sha256, rpc, xdr } from "@stellar/stellar-sdk";
import { type AccountCall, type AccountRefusal, type AccountSigner, addRuleCall, computeDeployedContractId, hexToBytes, readAccountRefusal, signerScVal, transferCall } from "@parsec/sdk";
import { persistentKeysOf } from "../lifetime.js";
import { submitOperation } from "../submit.js";
import { AUTH_LEDGERS, explorerTxUrl } from "./fee-payer.js";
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

interface ContractCall {
  contract: string;
  function: string;
  args: xdr.ScVal[];
  auth: xdr.SorobanAuthorizationEntry[];
}

interface SmartAccountCalls {
  accountId: string;
  calls: AccountCall[];
  auth: xdr.SorobanAuthorizationEntry[];
  probe?: { call: AccountCall; auth: xdr.SorobanAuthorizationEntry[] };
}

type Simulated = { ok: true; data: xdr.SorobanTransactionData } | { ok: false; refusal: AccountRefusal | null; error: string };

/**
 * Calls of smart accounts built with OpenZeppelin's code. Their owner or agent has signed them; this
 * server only pays the network fee, and it never sees a key.
 */
export abstract class SmartAccounts extends Wallets {
  private readonly passed = new Map<string, xdr.SorobanTransactionData>();

  /** One call as it is, or several in one transaction through `parsec-batch`. `payer` runs the list and owns the new contract. */
  private operationOf(payer: string, calls: AccountCall[], auth: xdr.SorobanAuthorizationEntry[], open?: { wasmHash: string; salt: string; args: xdr.ScVal[] }, credentials: xdr.SorobanCredentials = xdr.SorobanCredentials.sorobanCredentialsSourceAccount()): ContractCall {
    if (calls.length === 1 && !open) return { contract: calls[0]!.contract, function: calls[0]!.method, args: calls[0]!.args, auth };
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
                  new xdr.ContractIdPreimageFromAddress({ address: Address.fromString(payer).toScAddress(), salt: Buffer.from(open.salt, "hex") })
                ),
                executable: xdr.ContractExecutable.contractExecutableWasm(Buffer.from(open.wasmHash, "hex")),
                constructorArgs: open.args,
              })
            ),
            subInvocations: [],
          }),
        ]
      : [];
    // All that `payer` agrees to: running this exact list, and the one new contract in it.
    const own = new xdr.SorobanAuthorizationEntry({
      credentials,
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
    return { contract: batchId, function: "run", args: [address(payer), deploys, list], auth: [own, ...auth] };
  }

  private async tryOperation(sender: string, accountId: string, operation: xdr.Operation): Promise<Simulated> {
    const { usdPolicyId, stopCardId } = this.cfg.deployment.contracts;
    const tx = new TransactionBuilder(await this.rpcClient.server.getAccount(sender), { fee: "100", networkPassphrase: this.cfg.networkPassphrase }).addOperation(operation).setTimeout(60).build();
    const sim = await this.rpcClient.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) return { ok: false, refusal: readAccountRefusal(sim.events, { accountId, usdPolicyId, stopCardId }), error: String(sim.error).split("\n")[0]! };
    const data = sim.transactionData.build();
    if (BigInt(data.resourceFee) > MAX_RESOURCE_FEE) throw new Error("This call costs more than the fee payer spends on one");
    return { ok: true, data };
  }

  private async sendOperation(sender: Keypair, operation: xdr.Operation, data: xdr.SorobanTransactionData) {
    const sent = await submitOperation({ server: this.rpcClient.server, payer: sender, networkPassphrase: this.cfg.networkPassphrase, operation, data });
    if (sent.final.status === "SUCCESS") this.keepAlive(persistentKeysOf(data));
    return sent;
  }

  /** A new account: rule 0 belongs to the visitor's key, rule 1 to the agent's, with nothing that holds it back. */
  public async openSmartAccount(p: SmartAccountOpening): Promise<{ contractId: string; txHash: string; explorerUrl: string }> {
    const { smartAccountVerifierId } = this.cfg.deployment.contracts;
    const { smartAccount } = this.cfg.deployment.wasmHashes;
    if (!smartAccountVerifierId || !smartAccount) throw new Error("This deployment cannot open such accounts");
    // The browser computed the address with the fee payer as the deployer, so that one has to agree, whoever sends it.
    const sponsor = await this.getSponsorKeypair();
    const contractId = computeDeployedContractId({ deployer: sponsor.publicKey(), salt: hexToBytes(p.saltHex), networkPassphrase: this.cfg.networkPassphrase });
    const signer = (publicKeyHex: string): AccountSigner => ({ kind: "key", verifier: smartAccountVerifierId, publicKeyHex });
    const calls = [addRuleCall(contractId, { name: AGENT_RULE, signers: [signer(p.agentKeyHex)], policies: [] })];
    const account = { wasmHash: smartAccount, salt: p.saltHex, args: [xdr.ScVal.scvString("owner"), xdr.ScVal.scvVec([signerScVal(signer(p.ownerKeyHex))]), xdr.ScVal.scvMap([])] };
    const { hash, final } = await this.withSender(async (sender) => {
      const operation = await this.bySponsor(sponsor, sender, (credentials) => this.operationOf(sponsor.publicKey(), calls, p.auth, account, credentials));
      const tried = await this.tryOperation(sender.publicKey(), contractId, operation);
      if (!tried.ok) throw new Error(`The account was not opened: ${tried.refusal?.qualifiedName ?? tried.error}`);
      // Friendbot pays contracts too, so the test money rarely comes from the fee payer.
      const [sent] = await Promise.all([this.sendOperation(sender, operation, tried.data), this.fundContract(contractId)]);
      return sent;
    });
    if (final.status !== "SUCCESS") throw new Error(`Transaction ${hash} ended with status ${final.status}`);
    return { contractId, txHash: hash, explorerUrl: explorerTxUrl(hash) };
  }

  /** An operation whose first authorization is the fee payer's: by the transaction itself, or signed when another account sends it. */
  private async bySponsor(sponsor: Keypair, sender: Keypair, build: (credentials?: xdr.SorobanCredentials) => ContractCall): Promise<xdr.Operation> {
    if (sender.publicKey() === sponsor.publicKey()) return Operation.invokeContractFunction(build());
    const until = (await this.rpcClient.server.getHealth()).latestLedger + AUTH_LEDGERS;
    const unsigned = xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(sponsor.publicKey()).toScAddress(),
        nonce: randomBytes(8).readBigInt64BE(),
        signatureExpirationLedger: until,
        signature: xdr.ScVal.scvVoid(),
      })
    );
    const { auth, ...call } = build(unsigned);
    return Operation.invokeContractFunction({ ...call, auth: [await authorizeEntry(auth[0]!, sponsor, until, this.cfg.networkPassphrase), ...auth.slice(1)] });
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
  public async callAsSmartAccount(p: SmartAccountCalls): Promise<AccountCallAnswer> {
    const { auth, probe } = p;
    if ([...auth, ...(probe?.auth ?? [])].some((a) => a.credentials.type !== "sorobanCredentialsAddress")) throw new Error("Each authorization has to name who signed it");
    return this.withSender((sender) => this.callFrom(sender, p));
  }

  private async callFrom(sender: Keypair, { accountId, calls, auth, probe }: SmartAccountCalls): Promise<AccountCallAnswer> {
    const from = sender.publicKey();
    const operation = Operation.invokeContractFunction(this.operationOf(from, calls, auth));
    const isPayment = calls.length === 1 && calls[0]!.method === "transfer";
    const tried = await this.tryOperation(from, accountId, operation);
    if (tried.ok) {
      const { hash, final } = await this.sendOperation(sender, operation, tried.data);
      if (final.status !== "SUCCESS") throw new Error(`Transaction ${hash} ended with status ${final.status}`);
      if (isPayment) this.remember(accountId, tried.data);
      else this.passed.delete(accountId);
      return { status: "done", txHash: hash, explorerUrl: explorerTxUrl(hash), ledger: final.ledger };
    }
    const refused = { status: "refused" as const, refusal: tried.refusal, error: tried.error };
    if (!isPayment || !tried.refusal) return { ...refused, txHash: null, explorerUrl: null };
    if (!this.passed.has(accountId) && probe) {
      const small = await this.tryOperation(from, accountId, Operation.invokeContractFunction(this.operationOf(from, [probe.call], probe.auth)));
      if (small.ok) this.remember(accountId, small.data);
    }
    const like = this.passed.get(accountId);
    if (!like) return { ...refused, txHash: null, explorerUrl: null };
    const data = new SorobanDataBuilder(like);
    const own = nonceKeys(auth);
    const { hash, final } = await this.sendOperation(sender, operation, data.setReadWrite([...data.getReadWrite().filter((k) => !isNonce(k)), ...own]).build());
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

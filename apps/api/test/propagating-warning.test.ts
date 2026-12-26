import assert from "node:assert/strict";
import { describe, it } from "vitest";
import {
  Account,
  Address,
  Keypair,
  Operation,
  StrKey,
  TransactionBuilder,
  authorizeEntry,
  nativeToScVal,
  xdr,
} from "@stellar/stellar-sdk";
import { MIN_WARNING_OWNERS, PropagatingWarningStore } from "../src/propagating-warning.js";

const NET_PASS = "Test SDF Network ; September 2015";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const NO_ACCOUNT = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

function randomContractId(seedByte: number): string {
  const bytes = Buffer.alloc(32, seedByte);
  return StrKey.encodeContract(bytes);
}

async function buildSignedTransferXdr(params: {
  vaultId: string;
  recipient: string;
  signer: Keypair;
  nonce: bigint;
}): Promise<string> {
  const args = [
    nativeToScVal(params.vaultId, { type: "address" }),
    nativeToScVal(params.recipient, { type: "address" }),
    nativeToScVal(500_000n, { type: "i128" }),
  ];
  const unsigned = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: Address.fromString(params.vaultId).toScAddress(),
        nonce: xdr.Int64.fromString(params.nonce.toString()),
        signatureExpirationLedger: 9_999_999,
        signature: xdr.ScVal.scvVoid(),
      })
    ),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
        new xdr.InvokeContractArgs({
          contractAddress: Address.fromString(XLM_SAC).toScAddress(),
          functionName: "transfer",
          args,
        })
      ),
      subInvocations: [],
    }),
  });
  const signed = await authorizeEntry(unsigned, params.signer, 9_999_999, NET_PASS);
  const tx = new TransactionBuilder(new Account(NO_ACCOUNT, "0"), {
    fee: "100",
    networkPassphrase: NET_PASS,
  })
    .addOperation(
      Operation.invokeContractFunction({
        contract: XLM_SAC,
        function: "transfer",
        args,
        auth: [signed],
      })
    )
    .setTimeout(30)
    .build();
  return tx.toXDR();
}

describe("PropagatingWarningStore", () => {
  it("resists single-wallet and single-owner 50-refusal smear attacks (count stays 1, below threshold 3)", async () => {
    const store = new PropagatingWarningStore();
    const merchant = Keypair.random().publicKey();
    const attackerAgent = Keypair.random();
    const attackerVault1 = randomContractId(11);
    const attackerVault2 = randomContractId(12);
    const attackerVault3 = randomContractId(13);

    // Attacker fires 50 validly signed #10 refusals from one wallet and two sibling wallets under the same owner.
    for (let i = 0; i < 50; i++) {
      const vaultId = i < 40 ? attackerVault1 : i < 45 ? attackerVault2 : attackerVault3;
      const xdrStr = await buildSignedTransferXdr({
        vaultId,
        recipient: merchant,
        signer: attackerAgent,
        nonce: BigInt(1000 + i),
      });
      const res = store.recordSignedRefusal({
        recipient: merchant,
        vaultId,
        ownerKey: "owner-attacker-pk-hash",
        agent: attackerAgent.publicKey(),
        errorCode: 10,
        transactionXdr: xdrStr,
        networkPassphrase: NET_PASS,
      });
      assert.equal(res.accepted, true);
    }

    const summary = store.getWarning(merchant);
    assert.equal(summary.distinctRefusedOwners, 1);
    assert.equal(summary.minThreshold, MIN_WARNING_OWNERS);
    assert.equal(summary.showWarning, false);
    assert.equal(summary.message, null);
  });

  it("ignores non-#10 refusals (#13 cap, #8 stop) and unsigned or wrongly signed #10 refusals", async () => {
    const store = new PropagatingWarningStore();
    const target = Keypair.random().publicKey();
    const realAgent = Keypair.random();
    const imposter = Keypair.random();
    const vaultId = randomContractId(21);

    const validXdr = await buildSignedTransferXdr({
      vaultId,
      recipient: target,
      signer: realAgent,
      nonce: 1n,
    });
    const forgedXdr = await buildSignedTransferXdr({
      vaultId,
      recipient: target,
      signer: imposter,
      nonce: 2n,
    });

    assert.equal(
      store.recordSignedRefusal({
        recipient: target,
        vaultId,
        ownerKey: "owner-1",
        agent: realAgent.publicKey(),
        errorCode: 13,
        transactionXdr: validXdr,
        networkPassphrase: NET_PASS,
      }).accepted,
      false
    );
    assert.equal(
      store.recordSignedRefusal({
        recipient: target,
        vaultId,
        ownerKey: "owner-2",
        agent: realAgent.publicKey(),
        errorCode: 8,
        transactionXdr: validXdr,
        networkPassphrase: NET_PASS,
      }).accepted,
      false
    );
    assert.equal(
      store.recordSignedRefusal({
        recipient: target,
        vaultId,
        ownerKey: "owner-3",
        agent: realAgent.publicKey(),
        errorCode: 10,
        transactionXdr: forgedXdr,
        networkPassphrase: NET_PASS,
      }).accepted,
      false
    );
    assert.equal(
      store.recordSignedRefusal({
        recipient: target,
        vaultId,
        ownerKey: "owner-4",
        agent: realAgent.publicKey(),
        errorCode: 10,
        transactionXdr: "not-valid-xdr",
        networkPassphrase: NET_PASS,
      }).accepted,
      false
    );

    const summary = store.getWarning(target);
    assert.equal(summary.distinctRefusedOwners, 0);
    assert.equal(summary.showWarning, false);
  });

  it("shows neutral warning at >= 3 distinct owners, includes approvals, and leaks no wallet or owner identities", async () => {
    const store = new PropagatingWarningStore();
    const target = Keypair.random().publicKey();

    for (let i = 1; i <= 3; i++) {
      const vaultId = randomContractId(30 + i);
      const agent = Keypair.random();
      const xdrStr = await buildSignedTransferXdr({
        vaultId,
        recipient: target,
        signer: agent,
        nonce: BigInt(500 + i),
      });
      const res = store.recordSignedRefusal({
        recipient: target,
        vaultId,
        ownerKey: `secret-owner-identity-${i}`,
        agent: agent.publicKey(),
        errorCode: 10,
        transactionXdr: xdrStr,
        networkPassphrase: NET_PASS,
      });
      assert.equal(res.accepted, true);
    }

    const withoutApprovals = store.getWarning(target);
    assert.equal(withoutApprovals.distinctRefusedOwners, 3);
    assert.equal(withoutApprovals.distinctApprovedOwners, 0);
    assert.equal(withoutApprovals.showWarning, true);
    assert.equal(
      withoutApprovals.message,
      "Agents in 3 other wallets tried to pay this address and were refused."
    );
    assert.ok(!JSON.stringify(withoutApprovals).includes("secret-owner-identity"));
    assert.ok(!withoutApprovals.message!.toLowerCase().includes("scam"));

    // Add 2 distinct approvals for the same address
    store.recordApproval(target, "approver-1");
    store.recordApproval(target, "approver-2");
    store.recordApproval(target, "approver-2"); // duplicate owner stays 2

    const withApprovals = store.getWarning(target);
    assert.equal(withApprovals.distinctApprovedOwners, 2);
    assert.equal(
      withApprovals.message,
      "Agents in 3 other wallets tried to pay this address and were refused. (refused by 3 wallets, approved by 2)"
    );
  });

  it("marks the shared demo stranger address separately so demo runs never appear as live warnings", async () => {
    const demoStranger = Keypair.random().publicKey();
    const store = new PropagatingWarningStore({ demoAddresses: [demoStranger] });

    for (let i = 1; i <= 5; i++) {
      const vaultId = randomContractId(60 + i);
      const agent = Keypair.random();
      const xdrStr = await buildSignedTransferXdr({
        vaultId,
        recipient: demoStranger,
        signer: agent,
        nonce: BigInt(900 + i),
      });
      store.recordSignedRefusal({
        recipient: demoStranger,
        vaultId,
        ownerKey: `demo-visitor-${i}`,
        agent: agent.publicKey(),
        errorCode: 10,
        transactionXdr: xdrStr,
        networkPassphrase: NET_PASS,
      });
    }

    const summary = store.getWarning(demoStranger);
    assert.equal(summary.isDemoAddress, true);
    assert.equal(summary.showWarning, false);
    assert.match(summary.message ?? "", /shared demo test address/i);
  });
});

import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, hash as sha256, scValToNative, xdr } from "@stellar/stellar-sdk";
import {
  PREPAID_SHOP_CHANNEL_WASM_HASH,
  buildPrepaidShopDeployOp,
  buildPrepaidShopReconcileArgs,
  generatePqKeypair,
  signPqAction,
  signPrepaidShopVaultAuth,
  verifyPqAction,
} from "../src/index.js";

const NET_PASS = "Test SDF Network ; September 2015";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";

function contractId(seedByte: number): string {
  return StrKey.encodeContract(Buffer.alloc(32, seedByte));
}

describe("prepaid-shop (G7 @stellar/mpp channel mode from Parsec vault)", () => {
  it("builds a vault-deployed one-way-channel op and refuses when vault is frozen", () => {
    const vaultId = contractId(7);
    const seller = Keypair.random().publicKey();
    const commitmentKey = Keypair.random().publicKey();
    const salt = new Uint8Array(32).fill(9);

    const op = buildPrepaidShopDeployOp({
      vaultId,
      tokenId: XLM_SAC,
      seller,
      commitmentKey,
      depositStroops: 1_000_000n,
      refundWaitingPeriodLedgers: 100,
      salt,
    });
    expect(op).toBeTruthy();
    expect(PREPAID_SHOP_CHANNEL_WASM_HASH).toHaveLength(64);

    expect(() =>
      buildPrepaidShopDeployOp({
        vaultId,
        tokenId: XLM_SAC,
        seller,
        commitmentKey,
        depositStroops: 1_000_000n,
        refundWaitingPeriodLedgers: 100,
        salt,
        vaultFrozen: true,
      })
    ).toThrow(/Vault is frozen/i);
  });

  it("signs a vault authorization entry with one ML-DSA-65 signature verifiable over the Soroban auth preimage", () => {
    const vaultId = contractId(8);
    const pq = generatePqKeypair("ml-dsa-65");
    const entry = new xdr.SorobanAuthorizationEntry({
      credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
        new xdr.SorobanAddressCredentials({
          address: Address.fromString(vaultId).toScAddress(),
          nonce: xdr.Int64.fromString("42"),
          signatureExpirationLedger: 1_000,
          signature: xdr.ScVal.scvVoid(),
        })
      ),
      rootInvocation: new xdr.SorobanAuthorizedInvocation({
        function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
          new xdr.InvokeContractArgs({
            contractAddress: Address.fromString(XLM_SAC).toScAddress(),
            functionName: "transfer",
            args: [],
          })
        ),
        subInvocations: [],
      }),
    });

    expect(() =>
      signPrepaidShopVaultAuth({
        entry,
        networkPassphrase: NET_PASS,
        validUntilLedger: 2_000,
        publicKey: pq.publicKey,
        sign: (msg) => signPqAction(pq.secretKey, "ml-dsa-65", msg).signature,
        vaultFrozen: true,
      })
    ).toThrow(/Vault is frozen/i);

    const signed = signPrepaidShopVaultAuth({
      entry,
      networkPassphrase: NET_PASS,
      validUntilLedger: 2_000,
      publicKey: pq.publicKey,
      sign: (msg) => signPqAction(pq.secretKey, "ml-dsa-65", msg).signature,
    });
    const creds = (signed.credentials as unknown as {
      address?: xdr.SorobanAddressCredentials | (() => xdr.SorobanAddressCredentials);
      value?: xdr.SorobanAddressCredentials;
    });
    const addrCreds = (typeof creds.address === "function" ? creds.address() : creds.address ?? creds.value) as unknown as {
      nonce: xdr.Int64;
      signatureExpirationLedger: number;
      signature: xdr.ScVal;
    };
    expect(addrCreds.signatureExpirationLedger).toBe(2_000);
    const preimage = xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
      new xdr.HashIdPreimageSorobanAuthorization({
        networkId: sha256(Buffer.from(NET_PASS, "utf8")),
        nonce: addrCreds.nonce,
        signatureExpirationLedger: 2_000,
        invocation: signed.rootInvocation,
      })
    );
    const payloadHash = new Uint8Array(sha256(preimage.toXDR()));
    const decoded = scValToNative(addrCreds.signature) as { public_key: Uint8Array; signature: Uint8Array };
    expect(verifyPqAction(new Uint8Array(decoded.signature), new Uint8Array(decoded.public_key), "ml-dsa-65", payloadHash)).toBe(true);
  });

  it("builds reconcile_direct_muxed_deposit args for the returned channel remainder", () => {
    const args = buildPrepaidShopReconcileArgs({
      tokenId: XLM_SAC,
      remainderStroops: 400_000n,
      closeTxHashHex: "34e67fd4159784b793d7fe9eb29081cc345d3b0673164c203f46bcb99a7342ec",
    });
    expect(args).toHaveLength(4);
  });
});

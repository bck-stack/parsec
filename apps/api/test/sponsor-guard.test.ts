import { describe, expect, it } from "vitest";
import { Address, Keypair, StrKey, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import { assertSponsorAgreesOnlyTo } from "../src/sponsor-guard.js";

const contract = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const [BATCH, WALLET, XLM, EVIL] = [contract(1), contract(2), contract(3), contract(4)];
const SPONSOR = Keypair.random().publicKey();
const at = (a: string) => Address.fromString(a).toScVal();
const invocation = (id: string, name: string, args: xdr.ScVal[], subInvocations: xdr.SorobanAuthorizedInvocation[] = []) =>
  new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({ contractAddress: Address.fromString(id).toScAddress(), functionName: name, args })
    ),
    subInvocations,
  });
const transfer = (to: string) => invocation(XLM, "transfer", [at(SPONSOR), at(to), nativeToScVal(5n, { type: "i128" })]);
/** What the simulation reports for `batch.run` naming WALLET, when the calls inside ask for `inner`. */
const agrees = (...inner: xdr.SorobanAuthorizedInvocation[]) => () =>
  assertSponsorAgreesOnlyTo(
    [new xdr.SorobanAuthorizationEntry({ credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(), rootInvocation: invocation(BATCH, "run", [], inner) })],
    { contractId: BATCH, args: [at(SPONSOR), xdr.ScVal.scvVec([xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol("contract"), val: at(WALLET) })])])], tokenIds: [XLM] }
  );

describe("assertSponsorAgreesOnlyTo", () => {
  it("lets the fee payer pay test money into the wallet it opens", () => {
    expect(agrees(invocation(WALLET, "deposit_muxed", [], [transfer(WALLET)]))).not.toThrow();
  });

  it("refuses a transaction in which a called contract also takes the fee payer's money", () => {
    expect(agrees(transfer(Keypair.random().publicKey()))).toThrow(/transfer of its own tokens/);
    expect(agrees(transfer(EVIL))).toThrow(/transfer of its own tokens/);
    expect(agrees(invocation(XLM, "approve", [at(SPONSOR), at(WALLET)]))).toThrow(/approve of its own tokens/);
    expect(agrees(invocation(EVIL, "anything", []))).toThrow(/anything on C/);
    expect(agrees(invocation(WALLET, "deposit_muxed", [], [invocation(EVIL, "take", [])]))).toThrow(/take on C/);
  });
});

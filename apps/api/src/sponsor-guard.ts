import { Address, xdr } from "@stellar/stellar-sdk";

/** Who has to sign this authorization. Null for the account that sends the transaction. */
export function signerOf({ credentials: c }: xdr.SorobanAuthorizationEntry): string | null {
  if (c.type === "sorobanCredentialsSourceAccount") return null;
  // Protocol 30 nodes answer with the second kind, older code writes the first.
  const named = c.type === "sorobanCredentialsAddress" ? c.address : c.type === "sorobanCredentialsAddressV2" ? c.addressV2 : c.addressWithDelegates.addressCredentials;
  return Address.fromScAddress(named.address).toString();
}

/** Every contract address inside `v`. */
function addressesIn(v: xdr.ScVal, found: Set<string>): Set<string> {
  if (v.type === "scvAddress") found.add(Address.fromScVal(v).toString());
  else if (v.type === "scvVec") for (const item of v.vec ?? []) addressesIn(item, found);
  else if (v.type === "scvMap") for (const e of v.map ?? []) addressesIn(e.val, found);
  return found;
}

/**
 * The fee payer signs whole transactions, and that signature also covers whatever a called contract
 * asks of the fee payer. Visitors choose some of those contracts, so before signing this looks at
 * what the simulation says the signature would allow. The fee payer agrees to the call itself, to
 * new contracts, and to paying test money into a contract that the call names. Anything else, a
 * transfer to a stranger above all, stops the transaction. When another account sends the call, the
 * fee payer signs an authorization of its own, and the same holds for that one.
 */
export function assertSponsorAgreesOnlyTo(
  auth: xdr.SorobanAuthorizationEntry[],
  call: { contractId: string; args: xdr.ScVal[]; tokenIds: string[]; feePayer?: string }
): void {
  const named = new Set([call.contractId]);
  for (const a of call.args) addressesIn(a, named);
  const refuse = (what: string): never => {
    throw new Error(`The fee payer does not sign this transaction: it would also allow ${what}`);
  };
  const check = (node: xdr.SorobanAuthorizedInvocation, isRoot: boolean) => {
    const fn = node.function;
    if (fn.type === "sorobanAuthorizedFunctionTypeContractFn") {
      const { contractAddress, functionName, args } = fn.contractFn;
      const contract = Address.fromScAddress(contractAddress).toString();
      const name = functionName.toString();
      if (isRoot && contract === call.contractId) {
        // The call this API built.
      } else if (call.tokenIds.includes(contract)) {
        const to = args[1]?.type === "scvAddress" ? Address.fromScVal(args[1]).toString() : "";
        if (name !== "transfer" || !named.has(to)) refuse(`${name} of its own tokens`);
      } else if (!named.has(contract)) refuse(`${name} on ${contract}`);
    }
    for (const sub of node.subInvocations) check(sub, false);
  };
  for (const entry of auth) {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount" || (call.feePayer && signerOf(entry) === call.feePayer)) check(entry.rootInvocation, true);
  }
}

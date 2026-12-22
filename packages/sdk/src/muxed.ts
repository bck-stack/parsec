import {
  Address,
  StrKey,
  encodeMuxedContractAddress,
  xdr,
} from "@stellar/stellar-sdk";

export interface ParsedSubAccount {
  wAddress: string;
  contractId: string;
  muxedId: string;
}

/**
 * Encodes a Soroban contract ID (`C...`) and a 64-bit unsigned sub-account ID
 * into a CAP-84 `W...` muxed contract address.
 */
export function encodeSubAccountAddress(
  contractId: string,
  muxedId: string | bigint | number
): string {
  if (!StrKey.isValidContract(contractId)) {
    throw new Error(`Invalid Soroban contract ID: ${contractId}`);
  }
  const idBig = typeof muxedId === "string" ? parseU64(muxedId) : BigInt(muxedId);
  if (idBig < 0n || idBig > U64_MAX) {
    throw new Error(`muxedId out of u64 range: ${muxedId}`);
  }
  return encodeMuxedContractAddress(contractId, idBig.toString(10));
}

export function isValidMuxedContract(addr: string): boolean {
  try {
    const parsed = Address.fromString(addr);
    return parsed.type === "muxedContract";
  } catch {
    return false;
  }
}

/** Largest CAP-84 muxed sub-account ID (`u64::MAX`). */
export const U64_MAX = 0xffff_ffff_ffff_ffffn;

/**
 * Strictly parses an unsigned 64-bit decimal string (no sign, no exponent, no whitespace
 * inside, no decimals). Leading zeros are accepted and normalized.
 */
export function parseU64(text: string | number | bigint): bigint {
  const raw = String(text).trim();
  if (!/^\d{1,20}$/.test(raw)) {
    throw new Error(`Sub-account ID must be an unsigned 64-bit integer (0 to ${U64_MAX}), got "${raw}"`);
  }
  const value = BigInt(raw);
  if (value > U64_MAX) {
    throw new Error(`Sub-account ID exceeds u64 maximum ${U64_MAX}: ${raw}`);
  }
  return value;
}

export interface KnownVault {
  name: string;
  contractId: string;
}

export interface DecodedSubAccount extends ParsedSubAccount {
  /** Name of the matching known vault, or `null` when the base contract is external. */
  vaultName: string | null;
  isKnownVault: boolean;
}

/**
 * Decodes a `W...` address into its base `C...` contract and `u64` ID, and reports whether
 * it targets one of the supplied vaults (for example Vault Alpha, Beta, Gamma).
 */
export function decodeSubAccountAddress(
  wAddr: string,
  knownVaults: readonly KnownVault[] = []
): DecodedSubAccount {
  const trimmed = wAddr.trim();
  if (!trimmed.startsWith("W")) {
    throw new Error("Expected a CAP-84 W... muxed contract address");
  }
  let parsed: ParsedSubAccount;
  try {
    parsed = parseSubAccountAddress(trimmed);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid W... address (bad length, encoding or checksum): ${detail}`);
  }
  const match = knownVaults.find((v) => v.contractId === parsed.contractId) ?? null;
  return {
    ...parsed,
    vaultName: match?.name ?? null,
    isKnownVault: match !== null,
  };
}

export function parseSubAccountAddress(wAddr: string): ParsedSubAccount {
  const parsed = Address.fromString(wAddr);
  if (parsed.type !== "muxedContract") {
    throw new Error(`Expected W... muxedContract address, got type ${parsed.type}`);
  }
  const scAddr = parsed.toScAddress();
  const muxed = scAddr.value as xdr.MuxedContract;
  const contractId = StrKey.encodeContract(
    Buffer.from((muxed.contractId as unknown as { toXDR: () => Uint8Array }).toXDR())
  );
  const muxedId = muxed.id.toString();
  return {
    wAddress: wAddr,
    contractId,
    muxedId,
  };
}

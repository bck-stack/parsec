import type { Express, RequestHandler } from "express";
import { verifySignedAgentRefusal } from "./auto-stop.js";
import type { ApiConfig } from "./config.js";

/**
 * Propagating warning across wallets (informational only).
 *
 * When agents in different wallets try to pay the same unapproved address and their vault
 * contracts refuse with ContractError #10 (RecipientNotAllowlisted) under a valid Ed25519 agent
 * signature, other wallet owners see a neutral count before deciding whether to approve it.
 *
 * Rules:
 * - Only ContractError #10 (RecipientNotAllowlisted) with a valid Ed25519 agent signature counts.
 *   Cap refusals (#13/#14), stops (#8/#24), and unsigned or forged refusals are ignored.
 * - Counts distinct owners (multiple wallets belonging to the same owner count as 1), never raw
 *   transaction count.
 * - Tracks distinct owners who approved the address alongside refusals ("refused by N wallets,
 *   approved by M").
 * - Shows a warning only when distinctRefusedOwners >= MIN_WARNING_OWNERS (default 3).
 * - Marks the shared demo stranger address separately so demo runs never pose as real warnings.
 * - Purely informational: never blocks a payment, never labels any address a scammer, and never
 *   reveals which wallet or owner tried to pay.
 */

export const MIN_WARNING_OWNERS = 3;
export const RECIPIENT_NOT_ALLOWLISTED_CODE = 10;

const ADDRESS_RE = /^[GC][A-Z2-7]{55}$/;

export interface PropagatingWarningSummary {
  address: string;
  distinctRefusedOwners: number;
  distinctApprovedOwners: number;
  minThreshold: number;
  showWarning: boolean;
  isDemoAddress: boolean;
  message: string | null;
}

export interface RecordSignedRefusalInput {
  recipient: string;
  vaultId: string;
  ownerKey: string;
  agent: string;
  errorCode: number;
  transactionXdr: string;
  networkPassphrase: string;
}

export class PropagatingWarningStore {
  private readonly refusedOwners = new Map<string, Set<string>>();
  private readonly approvedOwners = new Map<string, Set<string>>();
  private readonly demoAddresses = new Set<string>();
  private readonly minThreshold: number;

  constructor(opts?: { demoAddresses?: string[]; minThreshold?: number }) {
    this.minThreshold = opts?.minThreshold ?? MIN_WARNING_OWNERS;
    for (const addr of opts?.demoAddresses ?? []) {
      if (ADDRESS_RE.test(addr)) this.demoAddresses.add(addr);
    }
  }

  markDemoAddress(address: string): void {
    if (ADDRESS_RE.test(address)) this.demoAddresses.add(address);
  }

  /**
   * Records a refusal only when the error is #10 (RecipientNotAllowlisted) AND the transaction
   * carries a valid Ed25519 agent signature over the Soroban authorization payload whose signed
   * transfer targets `recipient`. Returns true if the refusal was accepted and counted.
   */
  recordSignedRefusal(input: RecordSignedRefusalInput): { accepted: boolean; reason?: string } {
    if (input.errorCode !== RECIPIENT_NOT_ALLOWLISTED_CODE) {
      return { accepted: false, reason: "not_error_10" };
    }
    if (!ADDRESS_RE.test(input.recipient) || !ADDRESS_RE.test(input.vaultId)) {
      return { accepted: false, reason: "invalid_address" };
    }
    const ownerKey = input.ownerKey.trim();
    if (!ownerKey) {
      return { accepted: false, reason: "missing_owner_key" };
    }
    const verified = verifySignedAgentRefusal({
      transactionXdr: input.transactionXdr,
      networkPassphrase: input.networkPassphrase,
      expectedVaultId: input.vaultId,
      expectedAgent: input.agent,
    });
    if (!verified.ok) {
      return { accepted: false, reason: verified.reason };
    }
    if (verified.recipient !== input.recipient) {
      return { accepted: false, reason: "recipient_mismatch" };
    }
    let set = this.refusedOwners.get(input.recipient);
    if (!set) {
      set = new Set();
      this.refusedOwners.set(input.recipient, set);
    }
    set.add(ownerKey);
    return { accepted: true };
  }

  /** Records that an owner approved `address` on their wallet allowlist. */
  recordApproval(address: string, ownerKey: string): void {
    if (!ADDRESS_RE.test(address) || !ownerKey.trim()) return;
    let set = this.approvedOwners.get(address);
    if (!set) {
      set = new Set();
      this.approvedOwners.set(address, set);
    }
    set.add(ownerKey.trim());
  }

  /** Returns a neutral, privacy-preserving summary for `address` (no wallet or owner identities). */
  getWarning(address: string): PropagatingWarningSummary {
    const isDemoAddress = this.demoAddresses.has(address);
    const distinctRefusedOwners = this.refusedOwners.get(address)?.size ?? 0;
    const distinctApprovedOwners = this.approvedOwners.get(address)?.size ?? 0;
    const showWarning = !isDemoAddress && distinctRefusedOwners >= this.minThreshold;

    let message: string | null = null;
    if (isDemoAddress) {
      message = "This is the shared demo test address that the attacks on this page use.";
    } else if (showWarning) {
      const base = `Agents in ${distinctRefusedOwners} other wallets tried to pay this address and were refused.`;
      message =
        distinctApprovedOwners > 0
          ? `${base} (refused by ${distinctRefusedOwners} wallets, approved by ${distinctApprovedOwners})`
          : base;
    }

    return {
      address,
      distinctRefusedOwners,
      distinctApprovedOwners,
      minThreshold: this.minThreshold,
      showWarning,
      isDemoAddress,
      message,
    };
  }
}

export function createPropagatingWarningStore(config: ApiConfig): PropagatingWarningStore {
  const x402Proof = config.deployment.proofs?.x402AgentPayment as
    | { blocked?: { attackerPayTo?: { payTo?: string } } }
    | undefined;
  const demoStranger = x402Proof?.blocked?.attackerPayTo?.payTo;
  const store = new PropagatingWarningStore({
    demoAddresses: demoStranger ? [demoStranger] : [],
  });
  // Seed known demo-approved payees under the demo owner key so approval counts are accurate.
  const demoOwner = config.deployment.guardianPkHashHex || "demo-owner";
  if (config.deployment.merchantPublicKey) {
    store.recordApproval(config.deployment.merchantPublicKey, demoOwner);
  }
  for (const seller of config.deployment.foreignSellers ?? []) {
    if (seller.payTo) store.recordApproval(seller.payTo, demoOwner);
  }
  return store;
}

export function registerWarningRoutes(deps: {
  app: Express;
  store: PropagatingWarningStore;
  rateLimit: RequestHandler;
}): void {
  const { app, store, rateLimit } = deps;

  app.get("/api/warnings/:address", rateLimit, (req, res) => {
    const address = String(req.params.address ?? "").trim();
    if (!ADDRESS_RE.test(address)) {
      return res.status(400).json({ error: "Address must be a valid Stellar G... or C... address" });
    }
    return res.status(200).json(store.getWarning(address));
  });
}

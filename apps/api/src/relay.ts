import type { ParsecRelay } from "./relay/types.js";
import { SmartAccounts } from "./relay/smart-accounts.js";

export * from "./relay/types.js";
export { ED25519_BASELINE_CPU } from "./relay/fee-payer.js";
export * from "./relay/shared-demo.js";
export { VAULT_GUARDIAN_NOT_CONFIGURED, scValToText } from "./relay/observer.js";
export { CUSTOM_VAULT_DEPOSIT_STROOPS } from "./relay/wallets.js";

/** The relay of the hosted API: Stellar Testnet through one RPC node, with one account that pays. */
export class LiveStellarRelay extends SmartAccounts implements ParsecRelay {}

/**
 * Browser entry (`@parsec/sdk/browser`): every SDK module except ML-DSA key generation and signing
 * (`pq.ts`) and `buildPolicyExport` (`policy-export.ts`, which signs). Those two are reachable
 * only through the async loaders below, so web bundles fetch `@noble/post-quantum/ml-dsa.js` in a
 * separate chunk the first time a page signs, never in the main chunk.
 */
export * from "./pq-payloads.js";
export * from "./muxed.js";
export * from "./voucher.js";
export * from "./rpc-nodes.js";
export * from "./rpc-retry.js";
export * from "./stellar.js";
export * from "./rpc-client.js";
export * from "./vault-actions.js";
export * from "./vault-payment.js";
export * from "./helper.js";
export * from "./hidden-limits.js";
export * from "./alarm.js";
export * from "./alarm-keys.js";
export * from "./exposure.js";
export * from "./smart-account.js";
export * from "./address-view.js";
export * from "./policy.js";
export * from "./waterfall.js";
export * from "./qr.js";
export * from "./discovery.js";
export * from "./stats.js";
export * from "./fleet.js";
export * from "./proofs.js";
export * from "./ledger-check.js";
export * from "./prepaid-shop.js";
export type { PqKeypair, PqSignResult } from "./pq-payloads.js";
export type { PolicyExport } from "./policy-export.js";

/** Loads `generatePqKeypair`, `signPqAction` and `verifyPqAction` (ML-DSA-44/65/87) on demand. */
export function loadPqSigning(): Promise<typeof import("./pq.js")> {
  return import("./pq.js");
}

/** Loads `buildPolicyExport` (signs `pq_set_agent_policy` with ML-DSA) on demand. */
export function loadPolicyExport(): Promise<typeof import("./policy-export.js")> {
  return import("./policy-export.js");
}
import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { buildCustomVaultGovernanceMessages, bytesToHex, computeDeployedContractId, generatePqKeypair, signPqAction } from "@parsec/sdk";
import type { ApiConfig } from "./config.js";
import type { ParsecRelay } from "./relay.js";

/** $1.00 per payment and $5.00 per 24 hours, the limits of the vault on the hosted demo. */
const PER_TX_USD_CAP_E7 = 10_000_000n;
const DAILY_USD_CAP_E7 = 50_000_000n;

/**
 * A vault for a copy of this app that runs without secrets: `git clone`, `pnpm start`, and the live
 * agent works. The fee payer is a fresh Friendbot account, the guardian key is made here, signs the
 * two setup actions and is dropped. Returns the contract ID.
 */
export async function deployLocalVault(params: { config: ApiConfig; relay: ParsecRelay; agent: string; payee: string }): Promise<string> {
  const { config, relay, agent, payee } = params;
  if (!config.local || !relay.deployCustomVault) throw new Error("this API cannot deploy a vault of its own");
  console.log("[parsec-api] no PARSEC_FEE_PAYER_SECRET: deploying this copy's own Testnet vault for the live agent (about 40 seconds, once)");
  const guardian = generatePqKeypair("ml-dsa-65");
  const salt = new Uint8Array(randomBytes(32));
  const { networkPassphrase } = config;
  const contractId = computeDeployedContractId({ deployer: Keypair.fromSecret(config.local.feePayerSecret).publicKey(), salt, networkPassphrase });
  const limits = {
    agent,
    dailyUsdCapE7: DAILY_USD_CAP_E7,
    perTxUsdCapE7: PER_TX_USD_CAP_E7,
    allowlist: [payee],
    expiresAt: BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400),
  };
  const messages = buildCustomVaultGovernanceMessages({
    networkPassphrase,
    contractId,
    policy: { ...limits, minIntervalSecs: 0n, revoked: false, keySigns: true },
    xlmSacId: config.deployment.contracts.xlmSacId,
  });
  const sign = (message: Uint8Array) => bytesToHex(signPqAction(guardian.secretKey, "ml-dsa-65", message).signature);
  await relay.deployCustomVault({
    saltHex: bytesToHex(salt),
    guardianPkHashHex: guardian.pkHashHex,
    guardianPublicKeyHex: bytesToHex(guardian.publicKey),
    policy: limits,
    setAgentSigHex: sign(messages.setAgentMessage),
    registerTokenSigHex: sign(messages.registerTokenMessage),
    expectedContractId: contractId,
  });
  console.log(`[parsec-api] the live agent pays from ${contractId}`);
  return contractId;
}

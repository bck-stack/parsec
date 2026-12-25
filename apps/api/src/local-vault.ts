import { randomBytes } from "node:crypto";
import { Keypair } from "@stellar/stellar-sdk";
import { buildOpeningOrders, bytesToHex, computeDeployedContractId, generatePqKeypair, signPqAction } from "@parsec/sdk";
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
export async function deployLocalVault(params: { config: ApiConfig; relay: ParsecRelay; agent: string; payees: string[] }): Promise<string> {
  const { config, relay, agent, payees } = params;
  if (!config.local || !relay.openWallets) throw new Error("this API cannot deploy a vault of its own");
  console.log("[parsec-api] no PARSEC_FEE_PAYER_SECRET: opening this copy's own Testnet wallet for the live agent (about 30 seconds, once)");
  const { networkPassphrase, deployment } = config;
  const { xlmSacId, usdcSacId } = deployment.contracts;
  const guardian = generatePqKeypair("ml-dsa-65");
  const deployer = Keypair.fromSecret(config.local.feePayerSecret).publicKey();
  const fresh = () => {
    const salt = new Uint8Array(randomBytes(32));
    return { saltHex: bytesToHex(salt), contractId: computeDeployedContractId({ deployer, salt, networkPassphrase }) };
  };
  const wallet = fresh();
  const orders = buildOpeningOrders({
    networkPassphrase,
    contractId: wallet.contractId,
    policy: {
      agent,
      dailyUsdCapE7: DAILY_USD_CAP_E7,
      perTxUsdCapE7: PER_TX_USD_CAP_E7,
      minIntervalSecs: 0n,
      allowlist: payees,
      expiresAt: BigInt(Math.floor(Date.now() / 1000) + 30 * 86_400),
      revoked: false,
      keySigns: true,
    },
    tokens: [
      { tokenId: xlmSacId, symbol: "XLM" },
      { tokenId: usdcSacId, symbol: "USDC" },
    ],
    reconciler: deployer,
  });
  const { contractId } = wallet;
  await relay.openWallets({
    guardianPublicKey: guardian.publicKey,
    killSwitch: fresh(),
    wallets: [{ ...wallet, orders: orders.map((call) => ({ call, signature: signPqAction(guardian.secretKey, "ml-dsa-65", call.message).signature })) }],
  });
  console.log(`[parsec-api] the live agent pays from ${contractId}`);
  return contractId;
}

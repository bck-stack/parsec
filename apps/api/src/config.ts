import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Keypair, Networks } from "@stellar/stellar-sdk";
import dotenv from "dotenv";
import { selectAgentSecret } from "./server-keys.js";

dotenv.config({ path: path.resolve(process.cwd(), ".env") });
dotenv.config({ path: path.resolve(process.cwd(), "../../.env") });

/** What Telegram has to send with every update. The API registers it itself, so without one of the owner's own it comes from the bot token. */
export const telegramWebhookSecret = (own: string | undefined, botToken: string | undefined): string | undefined =>
  own || (botToken ? createHmac("sha256", botToken).update("parsec-telegram-webhook-v1").digest("hex") : undefined);

/** Public address of services/model. It answers only requests signed with the key derived from the hosted API's secret. */
export const DEFAULT_MODEL_GATEWAY_URL = "https://parsec-model.launch-engine.workers.dev";

export interface ProofTx {
  label: string;
  txHash: string;
  explorerUrl: string;
  timestamp?: string;
  cpuInstructions?: number;
}

export interface DeploymentInfo {
  network: string;
  rpcUrl: string;
  networkPassphrase: string;
  deployedAt?: string;
  mldsaLockdownCpuInstructions?: number;
  sponsorPublicKey?: string;
  /**
   * Public key of the separate Testnet agent (Proofs #12, #13 and #14). The API
   * only needs its secret (`PARSEC_AGENT_SECRET`) for the optional live agent, and whoever holds
   * it is limited by the vaults' on-chain policies.
   */
  agentPublicKey?: string;
  /** Key of the hosted live agent, derived from the API's server secret; registered on the live vault only. */
  hostedAgentPublicKey?: string;
  /**
   * Independent Testnet merchant (public key only): the payee of the live agent spends and of the
   * x402 `agent-service`. Distinct from the sponsor and the agent; its secret stays in `.env`.
   */
  merchantPublicKey?: string;
  /** x402 sellers run by others, with the address each named in its 402 answer at deployment. */
  foreignSellers?: Array<{ name: string; what: string; url: string; payTo: string }>;
  /** Fleet vaults that each have a hosted agent of their own (public keys only). */
  fleetAgents?: Array<{ vaultId: string; agent: string }>;
  /** Number of CAP-85 vaults registered under `parsec-fleet-manager` (101 on the live deployment). */
  fleetSize?: number;
  /** Live `activate_fleet_lockdown` CPU at 4 vaults (simulated) and at the full fleet (submitted). */
  fleetLockdownCpu?: { vaults4: number; full: number };
  /** Live price guard quorum: `min_quorum` and the oracle networks behind it. */
  oracleQuorum?: { minQuorum: number; sources: string[] };
  /** A second stop card contract whose alarm key everybody has, and one wallet behind it. */
  alarmDrill?: { stopCardId: string; killSwitchId: string; vaultId: string; agent: string; payee: string };
  contracts: {
    priceGuardId: string;
    fleetManagerId: string;
    channelId: string;
    /** The funded showcase vaults: Vault Alpha, Beta and Gamma (the first 3 fleet vaults). */
    treasuryVaults: string[];
    /** Every CAP-85 ExternalRef vault under the fleet manager, in deployment order. */
    fleetVaults?: string[];
    /** Normal-Wasm Parsec vault used for the live x402 payments (Proof #14) and as P30 Control A. */
    x402VaultId?: string;
    /** The fleet vault that the hosted live agent pays from. */
    liveVaultId?: string;
    /** `parsec-redstone-adapter` (SEP-40 view over the RedStone multi-feed adapter). */
    redstoneAdapterId?: string;
    /** Live RedStone multi-feed adapter the parsec adapter reads. */
    redstoneMultiFeedId?: string;
    /** `parsec-chainlink-adapter` (SEP-40 view over Chainlink's feeds). */
    chainlinkAdapterId?: string;
    /** `parsec-usd-policy`: dollar limits for a smart account built on OpenZeppelin's contracts. */
    usdPolicyId?: string;
    /** OpenZeppelin's own example of a contract that checks Ed25519 signatures, for the accounts visitors open to try. */
    smartAccountVerifierId?: string;
    /** `parsec-batch`: opens a self-service wallet in one transaction. */
    batchId?: string;
    /** `parsec-hidden-limits`: keeps what agents showed of limits that are not on the ledger. */
    hiddenLimitsId?: string;
    /** `parsec-stop-card`: one deployment that keeps the stop cards of every owner. */
    stopCardId?: string;
    xlmSacId: string;
    usdcSacId: string;
    reflectorOracleId: string;
  };
  wasmHashes: {
    priceGuard: string;
    treasury: string;
    lockdown: string;
    channel: string;
    fleetManager: string;
    redstoneAdapter?: string;
    chainlinkAdapter?: string;
    usdPolicy?: string;
    /** OpenZeppelin's examples, unchanged: a smart account and the contract that checks its signatures. */
    smartAccount?: string;
    smartAccountVerifier?: string;
    hiddenLimits?: string;
    killSwitch?: string;
    batch?: string;
    stopCard?: string;
  };
  sampleMuxedAddress: string;
  activeChannelId: string;
  /**
   * Legacy pinned ML-DSA-65 guardian commitment (`pk_hash` hex). Deployments with separated keys
   * set it to `vaultGuardianPkHashHex`; older deployments used one key for fleet and vaults.
   */
  guardianPkHashHex?: string;
  /** Pinned commitment of the fleet lockdown guardian (`parsec-fleet-manager` only). */
  fleetGuardianPkHashHex?: string;
  /**
   * Pinned commitment of the offline vault custody guardian (Vault Alpha/Beta/Gamma and the
   * `parsec-channel` guardian). Its seed never lives on the hosted API.
   */
  vaultGuardianPkHashHex?: string;
  proofs?: Record<string, ProofTx>;
  recentTxs: Array<{ label: string; txHash: string; explorerUrl: string; timestamp: string }>;
}

export interface ApiConfig {
  port: number;
  rpcUrl: string;
  networkPassphrase: string;
  feePayerSecret: string;
  /**
   * Random Testnet keys for a copy that runs without `PARSEC_FEE_PAYER_SECRET`: a fee payer that
   * Friendbot funds on the first write, and an agent key. They live in memory only and are undefined
   * when a fee payer is configured.
   */
  local?: { feePayerSecret: string; agentSecret: string };
  mppEd25519SeedHex: string;
  /** Testnet agent key (`PARSEC_AGENT_SECRET`) of the live agent; unset disables it. */
  agentSecret?: string;
  /** OpenRouter key (`PARSEC_LLM_API_KEY`) of the live agent; unset disables it. */
  llmApiKey?: string;
  /** Keyless model gateway (services/model), called with requests signed by a key derived from `feePayerSecret`. */
  modelGatewayUrl?: string;
  /** Model IDs tried in order (`PARSEC_LLM_MODELS`, comma separated). */
  llmModels?: string[];
  deployment: DeploymentInfo;
  recoveryHtmlPath: string;
  /** Directory containing the built Mission Control UI (`apps/web/dist`), if present. */
  webDistDir?: string;
  /** Repository root holding `llms.txt` and `skill.md` (served by the discovery routes). */
  docsDir?: string;
  /** Horizon URL used as a fallback to confirm historical transactions. */
  horizonUrl?: string;
  /**
   * Server-held Testnet ML-DSA-65 seed of the fleet lockdown guardian
   * (`PARSEC_FLEET_GUARDIAN_SEED_HEX`, falling back to the legacy `PARSEC_GUARDIAN_SEED_HEX`).
   * It never reaches the browser. The API uses it only for `activate_fleet_lockdown` and
   * `restore_fleet_normal` (`useDemoGuardian`) and the auto-restore. The fleet manager is its
   * only on-chain holder, so it cannot sign vault custody actions. Unset = "not configured".
   */
  fleetGuardianSeedHex?: string;
  /**
   * Optional seed of the offline vault custody guardian (`PARSEC_VAULT_GUARDIAN_SEED_HEX`), which
   * controls `pq_withdraw`, policies, the token registry and `CustomAccount::__check_auth`.
   * It is unset on the hosted API and in CI; only a local `.env` holds it. When set, the API
   * uses it solely for the read-only enforcing-mode simulation in `verifyP30Auth`.
   */
  vaultGuardianSeedHex?: string;
  /** Friendbot used to fund the ephemeral fee payer when `PARSEC_FEE_PAYER_SECRET` is unset. */
  friendbotUrl?: string;
  /** Optional HMAC-SHA256 webhook signing secret (>= 32 chars); otherwise a per-process key is generated. */
  webhookSecret?: string;
  /** deployments/live-runs.json: the committed live guard heartbeat log (pnpm heartbeat). */
  liveRunsPath?: string;
  /** Optional Telegram bot token; replies are sent through the Bot API only when it is set. */
  telegramBotToken?: string;
  /** Optional value Telegram must send in `X-Telegram-Bot-Api-Secret-Token` (the setWebhook `secret_token`). */
  telegramWebhookSecret?: string;
  /**
   * Optional public origin (`PARSEC_PUBLIC_ORIGIN`, for example `https://parsec.example`) used for
   * links and Telegram Mini App buttons instead of the request Host. Telegram only opens
   * `web_app` buttons on HTTPS origins.
   */
  publicOrigin?: string;
  /**
   * Shared-demo re-lock cooldown after a fleet restore (`PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS`,
   * default 30000). Applies to `{ useDemoGuardian: true }` lockdowns only; `0` disables it.
   */
  demoLockdownCooldownMs?: number;
}

/** Non-negative integer milliseconds, or undefined when unset or malformed. */
function parseMs(value: string | undefined): number | undefined {
  const v = value?.trim();
  return v && /^\d+$/.test(v) ? Number(v) : undefined;
}

function findRootFile(relPath: string): string {
  const c1 = path.resolve(process.cwd(), relPath);
  if (fs.existsSync(c1)) return c1;
  return path.resolve(process.cwd(), "../../", relPath);
}

/** Accepts exactly 32 bytes of hex (64 chars); anything else is treated as unset. */
function parseSeedHex(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v && /^[0-9a-fA-F]{64}$/.test(v) ? v.toLowerCase() : undefined;
}

export function loadApiConfig(): ApiConfig {
  const depPath = findRootFile("deployments/testnet.json");
  let deployment: DeploymentInfo = {
    network: "testnet",
    rpcUrl: process.env.STELLAR_RPC_URL || "https://soroban-testnet.stellar.org",
    networkPassphrase:
      process.env.STELLAR_NETWORK_PASSPHRASE || "Test SDF Network ; September 2015",
    contracts: {
      priceGuardId: process.env.PARSEC_PRICE_GUARD_ID || "",
      fleetManagerId: process.env.PARSEC_FLEET_MANAGER_ID || "",
      channelId: process.env.PARSEC_CHANNEL_ID || "",
      treasuryVaults: process.env.PARSEC_TREASURY_ID
        ? [process.env.PARSEC_TREASURY_ID]
        : [],
      xlmSacId:
        process.env.STELLAR_XLM_SAC_ID ||
        "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC",
      usdcSacId:
        process.env.STELLAR_USDC_SAC_ID ||
        "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
      reflectorOracleId:
        process.env.REFLECTOR_CEX_ORACLE_ID ||
        "CCYOZJCOPG34LLQQ7N24YXBM7LL62R7ONMZ3G6WZAAYPB5OYKOMJRN63",
    },
    wasmHashes: {
      priceGuard: "",
      treasury: process.env.PARSEC_TREASURY_V2_WASM_HASH || "",
      lockdown: process.env.PARSEC_LOCKDOWN_WASM_HASH || "",
      channel: "",
      fleetManager: "",
    },
    sampleMuxedAddress: "",
    activeChannelId: process.env.PARSEC_ACTIVE_CHANNEL_ID || "1",
    recentTxs: [],
  };

  if (fs.existsSync(depPath)) {
    const raw = JSON.parse(fs.readFileSync(depPath, "utf8")) as Partial<DeploymentInfo>;
    deployment = {
      ...deployment,
      ...raw,
      contracts: {
        ...deployment.contracts,
        ...(raw.contracts ?? {}),
      },
      wasmHashes: {
        ...deployment.wasmHashes,
        ...(raw.wasmHashes ?? {}),
      },
      recentTxs: raw.recentTxs ?? deployment.recentTxs,
    };
  }

  const webIndex = findRootFile("apps/web/dist/index.html");
  const llmsTxt = findRootFile("llms.txt");

  return {
    port: Number(process.env.PORT || process.env.PARSEC_API_PORT || 8787),
    rpcUrl: deployment.rpcUrl,
    networkPassphrase: deployment.networkPassphrase,
    feePayerSecret: process.env.PARSEC_FEE_PAYER_SECRET || "",
    local:
      !process.env.PARSEC_FEE_PAYER_SECRET && deployment.networkPassphrase === Networks.TESTNET
        ? { feePayerSecret: Keypair.random().secret(), agentSecret: Keypair.random().secret() }
        : undefined,
    mppEd25519SeedHex: process.env.PARSEC_MPP_ED25519_SEED_HEX || "",
    agentSecret: selectAgentSecret({
      configured: process.env.PARSEC_AGENT_SECRET?.trim(),
      feePayerSecret: process.env.PARSEC_FEE_PAYER_SECRET || "",
      registered: [deployment.hostedAgentPublicKey, deployment.agentPublicKey],
    }),
    modelGatewayUrl: process.env.PARSEC_MODEL_GATEWAY_URL?.trim() || DEFAULT_MODEL_GATEWAY_URL,
    llmApiKey: process.env.PARSEC_LLM_API_KEY?.trim() || undefined,
    llmModels: process.env.PARSEC_LLM_MODELS?.split(",").map((m) => m.trim()).filter(Boolean),
    deployment,
    recoveryHtmlPath: findRootFile("recovery/parsec-recovery.html"),
    webDistDir: fs.existsSync(webIndex) ? path.dirname(webIndex) : undefined,
    docsDir: fs.existsSync(llmsTxt) ? path.dirname(llmsTxt) : undefined,
    horizonUrl: process.env.STELLAR_HORIZON_URL || "https://horizon-testnet.stellar.org",
    fleetGuardianSeedHex: parseSeedHex(
      process.env.PARSEC_FLEET_GUARDIAN_SEED_HEX ||
        process.env.PARSEC_GUARDIAN_SEED_HEX ||
        process.env.PARSEC_DEMO_PQ_SEED_HEX
    ),
    vaultGuardianSeedHex: parseSeedHex(process.env.PARSEC_VAULT_GUARDIAN_SEED_HEX),
    friendbotUrl: process.env.PARSEC_FRIENDBOT_URL?.trim() || "https://friendbot.stellar.org",
    webhookSecret: process.env.PARSEC_WEBHOOK_SECRET || undefined,
    liveRunsPath: path.join(path.dirname(depPath), "live-runs.json"),
    telegramBotToken: process.env.PARSEC_TELEGRAM_BOT_TOKEN?.trim() || undefined,
    telegramWebhookSecret: telegramWebhookSecret(process.env.PARSEC_TELEGRAM_WEBHOOK_SECRET?.trim(), process.env.PARSEC_TELEGRAM_BOT_TOKEN?.trim()),
    publicOrigin: process.env.PARSEC_PUBLIC_ORIGIN?.trim() || undefined,
    demoLockdownCooldownMs: parseMs(process.env.PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS),
  };
}

import {
  MCP_HTTP_PROTOCOL_VERSIONS,
  MPP_RATE_STROOPS_PER_TOKEN,
  PARSEC_API_ENDPOINTS,
  PARSEC_CLI_COMMANDS,
  PARSEC_MCP_TOOLS,
  WEBHOOK_SIGNATURE_HEADER,
} from "@parsec/sdk";
import type { DeploymentInfo } from "./config.js";
import type { ContractEventRecord } from "./relay.js";
import { TELEGRAM_BOT_HANDLE, TELEGRAM_BOT_URL } from "./origin.js";
import { TELEGRAM_CALLBACKS, TELEGRAM_COMMANDS, TELEGRAM_MINI_APP_TABS, telegramMiniAppUrl } from "./telegram.js";

export const VAULT_NAMES = ["Vault Alpha", "Vault Beta", "Vault Gamma"] as const;

/** Soroban function name for each recorded proof key in `deployments/testnet.json`. */
export const PROOF_FUNCTIONS: Record<string, string> = {
  depositMuxed: "deposit_muxed",
  setAgentPolicy: "pq_set_agent_policy",
  agentSpend: "agent_spend",
  delegatedAgentSpend: "agent_spend",
  // Proof #13: the SAC call itself; the vault authorizes it through CAP-71 __check_auth.
  delegatedSacTransfer: "transfer",
  // Proof #14: real x402 exact payment, XLM SAC.transfer(x402 vault -> merchant) signed by the agent key.
  x402AgentPayment: "transfer",
  // Proof #15: the order that stopped eight paying agents.
  fleetAgentsFreeze: "activate_fleet_lockdown",
  // Proof #16: the order that stopped two Parsec wallets and an OpenZeppelin smart account.
  killSwitch: "pq_freeze_all",
  // Proof #18: a stranger used a stop card.
  stopCard: "stop",
  // Proof #19: one dollar cap for two wallets.
  sharedCap: "pq_set_shared_cap",
  // Proof #20: an agent gave a helper part of its budget.
  helper: "set_helper",
  // Proof #21: a leaked key handed itself in.
  leakedKey: "report_leaked_key",
  // Proof #17: USDC SAC.transfer(x402 vault -> a seller run by another company).
  outsideSellers: "transfer",
  openChannel: "open_channel",
  settleVoucher: "settle_voucher",
  reconcile: "reconcile_direct_muxed_deposit",
  pqWithdraw: "pq_withdraw",
  pqWithdrawRecoveryCli: "pq_withdraw",
  activateFleetLockdown: "activate_fleet_lockdown",
  restoreFleetNormal: "restore_fleet_normal",
  customAccountCheckAuth: "__check_auth",
};

export type AuditSource = "deployment-proof" | "session" | "rpc-event";

export interface AuditRecord {
  source: AuditSource;
  timestamp: string;
  kind: string;
  label: string;
  function: string;
  contract: string;
  txHash: string;
  ledger: number | null;
  cpuInstructions: number | null;
  detail: string;
  explorerUrl: string;
}

export const AUDIT_CSV_COLUMNS: ReadonlyArray<keyof AuditRecord> = [
  "source",
  "timestamp",
  "kind",
  "label",
  "function",
  "contract",
  "txHash",
  "ledger",
  "cpuInstructions",
  "detail",
  "explorerUrl",
];

function explorerTx(hash: string): string {
  return hash ? `https://stellar.expert/explorer/testnet/tx/${hash}` : "";
}

function proofContract(key: string, deployment: DeploymentInfo): string {
  const { contracts } = deployment;
  if (key === "openChannel" || key === "settleVoucher") return contracts.channelId;
  if (key === "activateFleetLockdown" || key === "restoreFleetNormal" || key === "fleetAgentsFreeze") return contracts.fleetManagerId;
  if (key === "customAccountCheckAuth" || key === "delegatedSacTransfer" || key === "x402AgentPayment") return contracts.xlmSacId;
  if (key === "outsideSellers") return contracts.usdcSacId ?? "";
  // Each owner has a switch of their own, so the proof itself names the one it signed for.
  if (key === "killSwitch") return (deployment.proofs?.killSwitch as { killSwitchId?: string } | undefined)?.killSwitchId ?? "";
  if (key === "stopCard") return contracts.stopCardId ?? "";
  if (key === "sharedCap") return (deployment.proofs?.sharedCap as { killSwitchId?: string } | undefined)?.killSwitchId ?? "";
  if (key === "helper" || key === "leakedKey") return (deployment.proofs?.[key] as { wallet?: string } | undefined)?.wallet ?? "";
  return contracts.treasuryVaults[0] ?? "";
}

/** The verified on-chain proofs recorded in `deployments/testnet.json`, newest first. */
export function buildProofAuditRecords(deployment: DeploymentInfo): AuditRecord[] {
  const proofs = deployment.proofs ?? {};
  return Object.entries(proofs)
    .map(([key, p]) => {
      const extra = p as typeof p & { usdE7?: string; deltaStroops?: string; payloadHashHex?: string };
      const detail = [
        extra.usdE7 ? `usd_e7=${extra.usdE7}` : "",
        extra.deltaStroops ? `delta_stroops=${extra.deltaStroops}` : "",
        extra.payloadHashHex ? `payload_hash=${extra.payloadHashHex}` : "",
      ]
        .filter(Boolean)
        .join("; ");
      return {
        source: "deployment-proof" as const,
        timestamp: p.timestamp ?? deployment.deployedAt ?? "",
        kind: key,
        label: p.label,
        function: PROOF_FUNCTIONS[key] ?? key,
        contract: proofContract(key, deployment),
        txHash: p.txHash,
        ledger: null,
        cpuInstructions: p.cpuInstructions ?? null,
        detail,
        explorerUrl: p.explorerUrl || explorerTx(p.txHash),
      };
    })
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp));
}

/** Converts recent Soroban contract events into audit records. */
export function eventAuditRecords(events: ContractEventRecord[]): AuditRecord[] {
  return events.map((e) => ({
    source: "rpc-event" as const,
    timestamp: e.ledgerClosedAt,
    kind: "contract_event",
    label: `${e.contractName}: ${e.topics[0] ?? "event"}`,
    function: e.topics[0] ?? "",
    contract: e.contractId,
    txHash: e.txHash,
    ledger: e.ledger,
    cpuInstructions: null,
    detail: [`topics=${e.topics.slice(1).join("|")}`, `value=${e.value}`].join("; "),
    explorerUrl: explorerTx(e.txHash),
  }));
}

/**
 * RFC 4180 field escaping. Fields that start with `=`, `+`, `-`, `@`, tab or carriage return
 * are prefixed with `'` so spreadsheet software never evaluates them as formulas.
 */
export function csvEscape(value: unknown): string {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\r\n]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}

export function toCsv(records: AuditRecord[]): string {
  const lines = [AUDIT_CSV_COLUMNS.join(",")];
  for (const r of records) {
    lines.push(AUDIT_CSV_COLUMNS.map((c) => csvEscape(r[c])).join(","));
  }
  return `${lines.join("\r\n")}\r\n`;
}

/** `/.well-known/parsec.json`: one-call discovery document for agents and treasury clients. */
export function buildWellKnown(deployment: DeploymentInfo, origin: string) {
  const { contracts } = deployment;
  const abs = (p: string) => `${origin}${p}`;
  return {
    schema: "parsec-discovery/v1",
    name: "Parsec",
    summary:
      "Post-quantum (ML-DSA) treasury vaults, CAP-84 W... sub-accounts with a 70/20/10 waterfall, SEP-40 bounded agent spending, and HTTP 402 MPP per-token payment streams on Stellar Protocol 30.",
    network: deployment.network,
    networkPassphrase: deployment.networkPassphrase,
    protocolVersion: 30,
    rpcUrl: deployment.rpcUrl,
    deployedAt: deployment.deployedAt ?? null,
    scope:
      "Stellar Testnet only. Unaudited. The API relays with a Testnet-only sponsor account; simulations never submit transactions.",
    contracts: {
      priceGuard: contracts.priceGuardId,
      fleetManager: contracts.fleetManagerId,
      channel: contracts.channelId,
      ...(contracts.redstoneAdapterId ? { redstoneAdapter: contracts.redstoneAdapterId } : {}),
      ...(contracts.batchId ? { batch: contracts.batchId } : {}),
      ...(contracts.stopCardId ? { stopCard: contracts.stopCardId } : {}),
      ...(contracts.x402VaultId ? { x402Vault: contracts.x402VaultId } : {}),
      ...(contracts.fleetVaults ? { fleetVaults: contracts.fleetVaults } : {}),
      vaults: contracts.treasuryVaults.map((id, i) => ({ name: VAULT_NAMES[i] ?? `Vault ${i + 1}`, contractId: id })),
      xlmSac: contracts.xlmSacId,
      usdcSac: contracts.usdcSacId,
      reflectorOracle: contracts.reflectorOracleId,
    },
    wasmHashes: deployment.wasmHashes,
    sampleMuxedAddress: deployment.sampleMuxedAddress,
    mpp: {
      protocol: "MPP-Stellar-Channel",
      asset: "XLM",
      rateStroopsPerToken: MPP_RATE_STROOPS_PER_TOKEN.toString(),
      channelContract: contracts.channelId,
      activeChannelId: deployment.activeChannelId || "1",
      challenge: { method: "POST", url: abs("/api/mpp/inference"), status: 402 },
      stream: { method: "GET", url: abs("/api/mpp/stream") },
      settle: { method: "POST", url: abs("/api/mpp/settle") },
      pricing: "USD estimates use the live Reflector XLM/USD median read through parsec-price-guard.",
    },
    mcp: {
      package: "@parsec/mcp",
      transport: "stdio",
      command: "node packages/mcp/dist/index.js",
      env: { PARSEC_API_URL: origin },
      remote: {
        transport: "streamable-http",
        url: abs("/mcp"),
        method: "POST",
        protocolVersions: MCP_HTTP_PROTOCOL_VERSIONS,
        stateless: true,
        clientConfig: { mcpServers: { parsec: { type: "http", url: abs("/mcp") } } },
      },
      tools: PARSEC_MCP_TOOLS,
    },
    webhooks: {
      algorithm: "HMAC-SHA256",
      header: WEBHOOK_SIGNATURE_HEADER,
      signatureFormat: "sha256=<hex>",
      events: abs("/api/webhooks/events"),
      verify: abs("/api/webhooks/verify"),
      test: abs("/api/webhooks/test"),
      eventTypes: [
        "policy.cap_exceeded",
        "policy.recipient_not_allowlisted",
        "policy.spend_blocked",
        "oracle.guard_tripped",
        "fleet.lockdown_blocked",
        "fleet.lockdown_activated",
        "fleet.restored",
      ],
    },
    cli: { package: "@parsec/cli", binary: "parsec", commands: PARSEC_CLI_COMMANDS },
    telegram: {
      bot: TELEGRAM_BOT_HANDLE,
      botUrl: TELEGRAM_BOT_URL,
      readOnly: true,
      parseMode: "HTML",
      webhook: abs("/api/telegram/webhook"),
      status: abs("/api/telegram/status"),
      commands: TELEGRAM_COMMANDS.map((c) => c.usage),
      callbackQueries: TELEGRAM_CALLBACKS,
      miniApp: {
        url: telegramMiniAppUrl(origin),
        webAppButtons: origin.startsWith("https://"),
        deepLinkTabs: TELEGRAM_MINI_APP_TABS.map((tab) => ({ tab, url: telegramMiniAppUrl(origin, { tab }) })),
        statsView: telegramMiniAppUrl(origin, { view: "stats" }),
        frameAncestors: "'self' https://web.telegram.org https://*.telegram.org",
        externalScripts: 0,
      },
    },
    endpoints: PARSEC_API_ENDPOINTS.map((e) => ({ ...e, url: abs(e.path) })),
    docs: { llmsTxt: abs("/llms.txt"), skill: abs("/skill.md"), auditCsv: abs("/api/audit-log.csv") },
    proofs: Object.fromEntries(
      Object.entries(deployment.proofs ?? {}).map(([k, p]) => [k, { txHash: p.txHash, label: p.label }])
    ),
  };
}

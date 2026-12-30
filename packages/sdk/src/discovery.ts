/**
 * Machine-readable catalog of the Parsec agent surface (MCP tools, CLI commands, HTTP
 * endpoints, MPP pricing). Shared by `@parsec/mcp` (tool registration) and `apps/api`
 * (`/.well-known/parsec.json`) so the advertised schema never drifts from the real one.
 */

export interface McpToolInputSpec {
  name: string;
  type: "string" | "number" | "integer" | "enum";
  required: boolean;
  description: string;
  enumValues?: readonly string[];
  /** Inclusive lower bound for numeric inputs. */
  minimum?: number;
  /** Exclusive lower bound for numeric inputs. */
  exclusiveMinimum?: number;
  /** Inclusive upper bound for numeric inputs. */
  maximum?: number;
  /** Value used when an optional input is omitted. */
  defaultValue?: string | number;
}

export interface McpToolSpec {
  name: string;
  description: string;
  inputs: readonly McpToolInputSpec[];
  /** True when the tool can move funds or submit a transaction. */
  mutating: boolean;
}

export const REDTEAM_ATTACKS = [
  "over_usd_cap",
  "unlisted_recipient",
  "stale_oracle",
  "divergent_oracle",
  "locked_vault_agent",
] as const;
export type RedteamAttackName = (typeof REDTEAM_ATTACKS)[number];

export const PARSEC_MCP_TOOLS: readonly McpToolSpec[] = [
  {
    name: "parsec_network_status",
    description: "Live Stellar Protocol 30 ledger, deployed Parsec contract IDs, and fleet lockdown state.",
    inputs: [],
    mutating: false,
  },
  {
    name: "parsec_create_muxed_address",
    description: "Generates a CAP-84 W... muxed contract sub-account address for a vault and 64-bit ID.",
    inputs: [
      { name: "contractId", type: "string", required: true, description: "Soroban C... treasury contract ID" },
      { name: "muxedId", type: "string", required: true, description: "Unsigned 64-bit sub-account ID as a decimal string" },
    ],
    mutating: false,
  },
  {
    name: "parsec_decode_muxed_address",
    description: "Decodes a CAP-84 W... address into its base C... contract, u64 ID, and target Parsec vault.",
    inputs: [{ name: "wAddress", type: "string", required: true, description: "CAP-84 W... muxed contract address" }],
    mutating: false,
  },
  {
    name: "parsec_check_price_guard",
    description: "Queries live SEP-40 multi-oracle median USD price and spread from parsec-price-guard.",
    inputs: [
      {
        name: "assetSymbol",
        type: "string",
        required: false,
        description: "Asset symbol (e.g. XLM, USDC, BTC); default XLM",
        defaultValue: "XLM",
      },
    ],
    mutating: false,
  },
  {
    name: "parsec_stream_mpp_call",
    description: "Executes a paid HTTP 402 MPP streaming call with per-token off-chain vouchers under a USD cap.",
    inputs: [
      { name: "prompt", type: "string", required: true, description: "Prompt for the metered MPP inference stream" },
      {
        name: "maxUsd",
        type: "number",
        required: true,
        description: "Maximum USD cap for the streaming session",
        exclusiveMinimum: 0,
      },
      {
        name: "maxTokens",
        type: "integer",
        required: false,
        description: "Maximum tokens to stream (1 to 120)",
        minimum: 1,
        maximum: 120,
      },
    ],
    mutating: false,
  },
  {
    name: "parsec_simulate_agent_spend",
    description: "Runs a red-team preset (rogue amount, unlisted recipient, stale oracle) against the on-chain treasury guard.",
    inputs: [
      {
        name: "attack",
        type: "enum",
        required: false,
        description: "Red-team preset; default over_usd_cap",
        enumValues: REDTEAM_ATTACKS,
        defaultValue: "over_usd_cap",
      },
    ],
    mutating: false,
  },
  {
    name: "parsec_simulate_spend",
    description: "Simulates Vault Alpha agent_spend for a custom XLM amount against AgentPolicy and the SEP-40 USD cap. Nothing is submitted.",
    inputs: [
      {
        name: "amountXlm",
        type: "number",
        required: true,
        description: "XLM amount, greater than 0 and at most 1,000,000",
        exclusiveMinimum: 0,
        maximum: 1_000_000,
      },
      { name: "recipient", type: "string", required: false, description: "Optional G... or C... recipient; default is the allowlisted merchant" },
    ],
    mutating: false,
  },
  {
    name: "parsec_execute_agent_spend",
    description:
      "Live on-chain agent loop: simulates Vault Alpha agent_spend, and if the guardian-signed AgentPolicy and SEP-40 USD cap allow it, submits the spend on Stellar Testnet and returns the txHash. A spend the guard rejects (for example 20 XLM over the $1 per-tx cap, #13 PerTxCapExceeded) is not submitted and returns executed false with the exact on-chain error.",
    inputs: [
      {
        name: "amountXlm",
        type: "number",
        required: true,
        description: "XLM amount from 0.001 to 50 (0.05 XLM fits the $1 per-tx cap; 20 XLM is blocked with #13)",
        minimum: 0.001,
        maximum: 50,
      },
      { name: "recipient", type: "string", required: false, description: "Optional G... or C... recipient; default is the allowlisted merchant (others are blocked with #10)" },
    ],
    mutating: true,
  },
  {
    name: "parsec_verify_p30_auth",
    description: "Re-verifies the recorded CustomAccount __check_auth proof live: tx status, guardian commitment, and an enforcing-mode ML-DSA-65 simulation (0 XLM).",
    inputs: [],
    mutating: false,
  },
  {
    name: "parsec_fleet_status",
    description: "Inspects CAP-85 ExternalRef fleet vaults, active WASM hash, and lockdown state.",
    inputs: [],
    mutating: false,
  },
  {
    name: "parsec_prepaid_shop_status",
    description: "Reads from the ledger what a prepaid channel to a shop (an unmodified one-way-channel contract) holds, who opened it, and what the shop has collected.",
    inputs: [
      {
        name: "channelId",
        type: "string",
        required: true,
        description: "Deployed one-way-channel contract ID (C...)",
      },
    ],
    mutating: false,
  },
];

export interface CliCommandSpec {
  usage: string;
  description: string;
}

export const PARSEC_CLI_COMMANDS: readonly CliCommandSpec[] = [
  { usage: "parsec keygen --alg ml-dsa-44|ml-dsa-65|ml-dsa-87 [--seed <64-hex>]", description: "Generate an ML-DSA guardian keypair and its sha256 commitment" },
  { usage: "parsec muxed <C...> <u64-id>", description: "Encode a CAP-84 W... sub-account address" },
  { usage: "parsec decode <W...>", description: "Decode a W... address into its base C... contract and u64 ID" },
  { usage: "parsec price --asset XLM|USDC", description: "Read the live SEP-40 median price through parsec-price-guard" },
  { usage: "parsec pay <url> --max-usd 0.50 [--max-tokens 12] [--settle] [--no-stream] [--signer-seed <hex>]", description: "Pay an HTTP 402 MPP stream with client-signed per-token vouchers, optionally settle on-chain" },
  { usage: "parsec discover <origin>", description: "Fetch /.well-known/parsec.json from a Parsec API" },
  { usage: "parsec fleet status", description: "Inspect the CAP-85 fleet and its vaults" },
  { usage: "parsec fleet lockdown --seed <64-hex>", description: "Sign (not submit) an ML-DSA-65 fleet lockdown message" },
  { usage: "parsec address <G...|C...> [--agent <G...>] [--public]", description: "What one stolen key could take from an account or a Parsec wallet. Reads only; --public asks the public network" },
  { usage: "parsec alarm", description: "Make the two keys of the signature alarm again from their sentence and compare them with the contract" },
  { usage: "parsec demo", description: "Print a live network summary" },
  { usage: "parsec try [--keep [directory]] [--json]", description: "Open a wallet on Testnet, buy over x402, then rob it: every refusal is a failed transaction. --keep leaves a working wallet for your own agent" },
  { usage: "parsec stop|resume <parsec-owner.json>", description: "The owner's post-quantum order for a wallet that try --keep left" },
];

export interface ApiEndpointSpec {
  method: "GET" | "POST" | "HEAD";
  path: string;
  contentType: string;
  description: string;
}

export const PARSEC_API_ENDPOINTS: readonly ApiEndpointSpec[] = [
  { method: "GET", path: "/api/health", contentType: "application/json", description: "Liveness probe" },
  { method: "GET", path: "/api/state", contentType: "application/json", description: "Live ledger, contracts, XLM and USDC prices, fleet and vault buckets" },
  { method: "POST", path: "/api/mpp/inference", contentType: "application/json", description: "HTTP 402 pay-per-token gate: Stellar-MPP challenge without a voucher; with Authorization: Stellar-Voucher, the Ed25519 voucher is verified against the on-chain channel key and the paid tokens are returned (text by a hosted language model; `source` says when it was unavailable and a fixed text was used)" },
  { method: "GET", path: "/api/mpp/session", contentType: "application/json", description: "Channel cursor, rate, on-chain Ed25519 commitment key, and whether the server can countersign session vouchers" },
  { method: "POST", path: "/api/mpp/session", contentType: "application/json", description: "Register an ephemeral Ed25519 session key { sessionPkHex }; returns sessionId and the cursor. Vouchers signed with it are verified against it and settled with a server countersign (no voucher seed is ever published)" },
  { method: "POST", path: "/api/mpp/stream", contentType: "text/event-stream", description: "Client-signed SSE stream: the client signs one Ed25519 voucher per token, the server verifies each before releasing the token" },
  { method: "GET", path: "/api/mpp/stream", contentType: "text/event-stream", description: "Legacy server-signed SSE stream, one Ed25519 voucher per token" },
  { method: "POST", path: "/api/mpp/settle", contentType: "application/json", description: "Settle the latest voucher on-chain and reconcile 70/20/10; the demo channel is topped up from the sponsor first when under 1 XLM (409 with a code when it cannot be)" },
  { method: "POST", path: "/api/x402/agent-service", contentType: "application/json", description: "x402 v2 paid resource (exact, stellar:testnet): 402 + PAYMENT-REQUIRED without payment; with PAYMENT-SIGNATURE, @x402/stellar verifies and settles the CAP-71 delegated XLM SAC.transfer from the normal-Wasm Parsec x402 vault to the independent merchant ({ units } x 0.05 XLM, $1/tx cap enforced on-chain)" },
  { method: "POST", path: "/api/x402/payee-report", contentType: "application/json", description: "x402 v2 paid resource (0.05 XLM): { address } returns live Testnet facts about a Stellar account (age, balance, activity, warnings). The hosted live agent buys it with its buy_payee_report tool" },
  { method: "GET", path: "/api/agent", contentType: "application/json", description: "Live agent: whether a model is configured, the vault it pays from, the supplier address and its full system prompt" },
  { method: "POST", path: "/api/agent/run", contentType: "application/json", description: "Send { message, vaultId?, brief? } to the live agent. It pays from the shared demo vault or from your own vault that names it as agent. Each payment the model attempts is judged by the vault contract; returns paid, blocked, allowed_not_sent or failed per payment, with the transaction of paid and refused ones" },
  { method: "GET", path: "/api/vaults/deploy-custom", contentType: "application/json", description: "What you need to open your own wallet: deployer, price guard, tokens, stop card contract, code hashes and the limits of this API" },
  { method: "POST", path: "/api/vaults/deploy-custom", contentType: "application/json", description: "Open your own wallet and kill switch on Testnet in one transaction, with an ML-DSA-65 key that never leaves you. buildOpeningOrders of the SDK makes the orders to sign; the signatures are checked before any fee is spent" },
  { method: "GET", path: "/api/vaults/custom/:contractId", contentType: "application/json", description: "Inspect a vault: guardian commitment, nonce, policy for ?agent=, XLM buckets and a read-only 20 XLM over-cap simulation" },
  { method: "POST", path: "/api/vaults/custom/:contractId/actions", contentType: "application/json", description: "Submit one guardian-signed order to your vault: { nonce, guardianPublicKeyHex, signatureHex, action } with action freeze, unfreeze, set_limits, set_payee_ids, approve_payment, follow_switch, share_budget, leak_reward or withdraw. 409 returns the current nonce; the sponsor pays the fee" },
  { method: "GET", path: "/api/switches/:contractId", contentType: "application/json", description: "State of a kill switch: stopped or not, its stop card, the shared dollar cap and what is spent of it" },
  { method: "POST", path: "/api/switches/:contractId/actions", contentType: "application/json", description: "One signed order for every wallet behind the switch: freeze_all, resume_all, set_card or set_shared_cap. cancelPendingOn names wallets whose open approvals end in the same transaction" },
  { method: "GET", path: "/api/stop-cards/:owner", contentType: "application/json", description: "The stop card of any contract or account, whoever wrote it" },
  { method: "POST", path: "/api/stop-cards/:owner/stop", contentType: "application/json", description: "Use a stop card: { secretHex }. The secret on the card is all it takes, and stopping is all it does" },
  { method: "GET", path: "/api/alarm", contentType: "application/json", description: "The signature alarm: its two keys, its reward, whether it was raised, and the drill with the state of one wallet behind it" },
  { method: "POST", path: "/api/alarm/drill", contentType: "application/json", description: "Raise the alarm of the drill: { finder, signatureHex }, signed with the drill key that everybody has. It falls quiet by itself" },
  { method: "GET", path: "/api/open-key", contentType: "application/json", description: "The wallet whose agent key is public: the key, its limits, what is left today, the reward and the last attempts" },
  { method: "POST", path: "/api/open-key/attempts", contentType: "application/json", description: "Send one payment you signed with the public key: { transaction }. Returns paid or refused with the contract error and the transaction" },
  { method: "GET", path: "/api/leaked-keys/:vaultId/:agent", contentType: "application/json", description: "Whether a Parsec wallet knows this agent key, whether it was revoked, and the reward for handing it in" },
  { method: "POST", path: "/api/leaked-keys", contentType: "application/json", description: "Hand in a leaked agent key of any Parsec wallet: { vaultId, agent, finder, signatureHex }. The key stops working and the finder gets the reward its owner set aside" },
  { method: "POST", path: "/api/demo/simulate-spend", contentType: "application/json", description: "Simulate Vault Alpha agent_spend for { amountXlm, recipient? }" },
  { method: "POST", path: "/api/demo/agent-spend", contentType: "application/json", description: "Live agent loop for { amountXlm (0.001 to 50), recipient? }: blocked spends return executed false with the on-chain error (not submitted); allowed spends are submitted to Testnet and return txHash" },
  { method: "POST", path: "/api/demo/redteam", contentType: "application/json", description: "Simulate a red-team preset { attack }" },
  { method: "POST", path: "/api/demo/verify-p30-auth", contentType: "application/json", description: "Live re-verification of the CustomAccount __check_auth proof" },
  { method: "POST", path: "/api/qday/lockdown", contentType: "application/json", description: "activate_fleet_lockdown: { useDemoGuardian: true } (server-held guardian signs fleet_lock only; 409 FleetAlreadyLocked while locked, 429 LockdownCooldownActive right after a restore) or a caller-signed { publicKeyHex, signatureHex, nonce }" },
  { method: "POST", path: "/api/qday/restore", contentType: "application/json", description: "restore_fleet_normal: { useDemoGuardian: true } or a caller-signed { publicKeyHex, signatureHex, nonce }" },
  { method: "GET", path: "/api/qday/guardian", contentType: "application/json", description: "Server fleet guardian status: configured flag, public pk_hash commitment, two-action scope, and key separation from the offline vault custody guardian (never a seed)" },
  { method: "GET", path: "/api/demo/qday-auto-restore", contentType: "application/json", description: "Demo safeguard: pending automatic restore of a lockdown signed with the server-held demo guardian key" },
  { method: "GET", path: "/api/audit-log", contentType: "application/json", description: "Proof records, session events, and recent Soroban contract events" },
  { method: "GET", path: "/api/audit-log.csv", contentType: "text/csv", description: "The audit log as a downloadable CSV" },
  { method: "GET", path: "/api/recovery-html", contentType: "text/html", description: "Zero-CDN offline recovery signer" },
  { method: "POST", path: "/mcp", contentType: "application/json", description: "Streamable HTTP MCP endpoint (JSON-RPC 2.0: initialize, ping, tools/list, tools/call)" },
  { method: "GET", path: "/mcp", contentType: "application/json", description: "Remote MCP server capabilities and tool catalog" },
  { method: "GET", path: "/api/webhooks/events", contentType: "application/json", description: "Recent HMAC-SHA256 signed policy and kill-switch alerts (newest first, max 50)" },
  { method: "POST", path: "/api/webhooks/verify", contentType: "application/json", description: "Verify { payloadJson, signatureHeader } against the webhook signing key" },
  { method: "POST", path: "/api/webhooks/test", contentType: "application/json", description: "Emit a signed synthetic policy.cap_exceeded alert" },
  { method: "GET", path: "/api/stats", contentType: "application/json", description: "Live cumulative telemetry (ledger, prices, heartbeat runs, blocks, TTL) with a SHA-256 of the canonical payload" },
  { method: "POST", path: "/api/stats/check", contentType: "application/json", description: "Run one read-only live guard check now and append it to the session heartbeat history" },
  { method: "GET", path: "/api/snapshot", contentType: "application/json", description: "Freeze the current stats payload and return its SHA-256 and shareable link" },
  { method: "GET", path: "/api/snapshot/:sha256", contentType: "application/json", description: "Fetch a frozen stats snapshot by its SHA-256" },
  { method: "POST", path: "/api/telegram/webhook", contentType: "application/json", description: "Optional Telegram bot webhook: /start, /help, /fleet, /check <amount>, /stats, /proofs and inline callback buttons (cb:fleet, cb:check:<amount>, cb:stats, cb:proofs, cb:help), HTML cards, read-only" },
  { method: "GET", path: "/api/telegram/status", contentType: "application/json", description: "Telegram bot configuration flags, command list, Mini App menu button URL and deep-link tabs (no secrets)" },
  { method: "GET", path: "/recovery", contentType: "text/html", description: "Offline recovery signer served inline, never frameable (X-Frame-Options: DENY, CSP default-src 'none')" },
  { method: "GET", path: "/llms.txt", contentType: "text/plain", description: "Plain-text overview for automated clients" },
  { method: "GET", path: "/skill.md", contentType: "text/markdown", description: "Step-by-step agent playbook" },
  { method: "GET", path: "/.well-known/parsec.json", contentType: "application/json", description: "This discovery document" },
];

/** MPP metering rate: 10,000 stroops (0.001 XLM) per streamed token. */
export const MPP_RATE_STROOPS_PER_TOKEN = 10_000n;

/** MCP protocol revisions accepted by the remote `POST /mcp` endpoint, newest first. */
export const MCP_HTTP_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;

/** Header that carries the `sha256=<hex>` HMAC of a Parsec webhook payload. */
export const WEBHOOK_SIGNATURE_HEADER = "X-Parsec-Signature-256";

export interface JsonSchemaObject {
  type: "object";
  properties: Record<string, Record<string, unknown>>;
  required: string[];
  additionalProperties: boolean;
}

/** JSON Schema (draft 2020-12 subset) for one catalog tool, as returned by MCP `tools/list`. */
export function mcpToolJsonSchema(spec: McpToolSpec): JsonSchemaObject {
  const properties: Record<string, Record<string, unknown>> = {};
  const required: string[] = [];
  for (const input of spec.inputs) {
    const prop: Record<string, unknown> = { description: input.description };
    if (input.type === "enum") {
      prop.type = "string";
      prop.enum = [...(input.enumValues ?? [])];
    } else if (input.type === "string") {
      prop.type = "string";
      prop.minLength = 1;
    } else {
      prop.type = input.type;
      if (input.minimum !== undefined) prop.minimum = input.minimum;
      if (input.exclusiveMinimum !== undefined) prop.exclusiveMinimum = input.exclusiveMinimum;
      if (input.maximum !== undefined) prop.maximum = input.maximum;
    }
    if (input.defaultValue !== undefined) prop.default = input.defaultValue;
    properties[input.name] = prop;
    if (input.required) required.push(input.name);
  }
  return { type: "object", properties, required, additionalProperties: false };
}

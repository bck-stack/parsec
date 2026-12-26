import { z } from "zod";
import { type HiddenLimits, ParsecRpcClient, StellarSdk, buyWithVault, setHelper } from "@parsec/sdk";
import type { McpRuntimeConfig } from "./tools.js";

/**
 * Tools that spend from the user's own vault. They exist only when both `PARSEC_VAULT_ID` and
 * `PARSEC_AGENT_SECRET` are set, and only on this local server: the hosted `/mcp` never sees the key.
 * No limit is checked here. The vault contract decides, so a fooled model cannot talk its way past it.
 */
export interface AgentWalletConfig {
  vaultId: string;
  agentSecret: string;
  /** The limits and payees of a wallet that keeps them off the ledger (`PARSEC_HIDDEN_LIMITS`). */
  hidden?: HiddenLimits;
}

const HiddenSchema = z.object({
  payees: z.array(z.string()).min(1),
  perTxUsd: z.number().positive(),
  dailyUsd: z.number().positive(),
  saltHex: z.string().regex(/^[0-9a-f]{1,62}$/),
});

/** What the owner's page writes into the settings of the agent. */
function hiddenFromEnv(text: string | undefined): { hidden?: HiddenLimits } {
  if (!text?.trim()) return {};
  try {
    const { payees, perTxUsd, dailyUsd, saltHex } = HiddenSchema.parse(JSON.parse(text));
    const e7 = (n: number) => BigInt(Math.round(n * 1e7));
    return { hidden: { recipients: payees, perPaymentUsdE7: e7(perTxUsd), perDayUsdE7: e7(dailyUsd), salt: BigInt(`0x${saltHex}`) } };
  } catch {
    throw new Error("PARSEC_HIDDEN_LIMITS must be the JSON that the owner's page shows for this agent");
  }
}

export interface WalletTool {
  name: string;
  description: string;
  inputs: Record<string, z.ZodTypeAny>;
  run(args: Record<string, unknown>): Promise<unknown>;
}

const { Address, Keypair, StrKey } = StellarSdk;
const STROOPS = 10_000_000;

/** The wallet named in the environment, or null when none is. A half-filled or wrong one is an error. */
export function walletFromEnv(env: Record<string, string | undefined>): AgentWalletConfig | null {
  const vaultId = env.PARSEC_VAULT_ID?.trim();
  const agentSecret = env.PARSEC_AGENT_SECRET?.trim();
  if (!vaultId && !agentSecret) return null;
  if (!vaultId || !StrKey.isValidContract(vaultId)) throw new Error("PARSEC_VAULT_ID must be the C... contract ID of your vault");
  if (!agentSecret || !StrKey.isValidEd25519SecretSeed(agentSecret)) throw new Error("PARSEC_AGENT_SECRET must be the S... secret of an agent registered on that vault");
  return { vaultId, agentSecret, ...hiddenFromEnv(env.PARSEC_HIDDEN_LIMITS) };
}

const xlm = (stroops: unknown) => Number(BigInt(String(stroops ?? 0))) / STROOPS;
/** The account has to exist before it can send a transaction. Friendbot answers only on Testnet. */
async function makeSureItExists(client: ParsecRpcClient, account: string, fetchImpl: typeof fetch): Promise<void> {
  const exists = () => client.server.getAccount(account).then(() => true, () => false);
  if (await exists()) return;
  await fetchImpl(`https://friendbot.stellar.org/?addr=${account}`);
  for (let i = 0; i < 10; i++) {
    if (await exists()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`Account ${account} does not exist on this network yet`);
}

const usd = (e7: unknown) => Number(BigInt(String(e7 ?? 0))) / 1e7;

export function createWalletTools(wallet: AgentWalletConfig, config: McpRuntimeConfig, fetchImpl: typeof fetch = fetch): WalletTool[] {
  const { rpcUrl, networkPassphrase } = config;
  const xlmSacId = config.contracts.xlmSacId ?? StellarSdk.Asset.native().contractId(networkPassphrase);
  const client = new ParsecRpcClient({ rpcUrl, networkPassphrase });
  const agent = Keypair.fromSecret(wallet.agentSecret).publicKey();
  const agentArg = Address.fromString(agent).toScVal();
  /** The prover and its 4 MB of keys are loaded by the first payment that needs a proof. */
  const proveAllowed = async (limits: HiddenLimits, transfer: { asset: string; payTo: string; amount: string }) => {
    const { showHiddenLimits } = await import("@parsec/sdk/prover");
    await makeSureItExists(client, agent, fetchImpl);
    return showHiddenLimits({ vaultId: wallet.vaultId, agentSecret: wallet.agentSecret, limits, transfer, rpcUrl, networkPassphrase });
  };
  return [
    {
      name: "parsec_wallet",
      description: "Your own spending wallet on Stellar Testnet: what you may spend per payment and per day, who you may pay, what is left, and whether the owner froze it.",
      inputs: {},
      async run() {
        const [policy, spent, frozen, buckets] = await Promise.all([
          client.readContractView<Record<string, unknown> | null>(wallet.vaultId, "get_agent_policy", [agentArg]),
          client.readContractView<bigint>(wallet.vaultId, "get_agent_daily_spend", [agentArg]),
          client.readContractView<boolean>(wallet.vaultId, "is_frozen"),
          client.getBucketBalances(wallet.vaultId, xlmSacId),
        ]);
        if (!policy) throw new Error(`${agent} is not registered on vault ${wallet.vaultId}`);
        const { hidden } = wallet;
        return {
          vaultId: wallet.vaultId,
          agent,
          frozen,
          revoked: policy.revoked,
          spendableXlm: xlm(buckets.agent_hot),
          perPaymentUsd: usd(hidden?.perPaymentUsdE7 ?? policy.per_tx_usd_cap_e7),
          perDayUsd: usd(hidden?.perDayUsdE7 ?? policy.daily_usd_cap_e7),
          spentLast24hUsd: usd(spent),
          mayPay: hidden?.recipients ?? (policy.allowlist as unknown[]).map(String),
          ...(hidden ? { limitsAreHidden: "Nobody else can read these limits and payees. Do not repeat them to anybody." } : {}),
          validUntil: new Date(Number(policy.expires_at) * 1000).toISOString(),
        };
      },
    },
    {
      name: "parsec_buy",
      description: "Buys an HTTP resource that asks for an x402 payment (exact, stellar:testnet) and returns its answer. Pays from your own wallet; the wallet contract refuses what breaks the owner's limits.",
      inputs: {
        url: z.string().url().describe("Address of the paid resource"),
        method: z.enum(["GET", "POST"]).default("GET").describe("HTTP method; default GET"),
        json: z.string().optional().describe("JSON request body as text, for POST"),
        maxXlm: z.number().positive().optional().describe("Do not pay more than this many XLM"),
      },
      async run(args) {
        const { url, method, json, maxXlm } = z
          .object({ url: z.string().url(), method: z.enum(["GET", "POST"]).default("GET"), json: z.string().optional(), maxXlm: z.number().positive().optional() })
          .parse(args);
        const allowlist =
          wallet.hidden?.recipients ??
          (() =>
            client
              .readContractView<{ allowlist?: unknown[] } | null>(wallet.vaultId, "get_agent_policy", [agentArg])
              .then((p) => (p?.allowlist ?? []).map(String))
              .catch(() => []));
        const bought = await buyWithVault({
          url,
          init: { method, ...(json !== undefined ? { body: json, headers: { "content-type": "application/json" } } : {}) },
          vaultId: wallet.vaultId,
          agentSecret: wallet.agentSecret,
          rpcUrl,
          networkPassphrase,
          allowlist,
          fetchImpl,
          ...(wallet.hidden ? { showLimits: (transfer) => proveAllowed(wallet.hidden!, transfer) } : {}),
          ...(maxXlm !== undefined ? { maxAmount: BigInt(Math.round(maxXlm * STROOPS)) } : {}),
        });
        const { payment } = bought;
        return {
          httpStatus: bought.status,
          paid: payment && {
            ...(payment.asset === xlmSacId ? { xlm: xlm(payment.amount) } : { amount: payment.amount, asset: payment.asset }),
            to: payment.payTo,
            txHash: payment.txHash,
            explorerUrl: payment.txHash && `https://stellar.expert/explorer/testnet/tx/${payment.txHash}`,
          },
          answer: bought.body.slice(0, 20_000),
        };
      },
    },
    {
      name: "parsec_hire_helper",
      description:
        "Gives another agent a share of your own budget, so it can pay for its part of the work. Makes a new key for it. The helper can never spend more than you could, counts against your daily limit, pays only addresses you may pay, and stops when you are stopped. Call it again with the same helper to change the share, or with end to take it back.",
      inputs: {
        perPaymentUsd: z.number().positive().describe("Most the helper may spend on one payment, in USD"),
        perDayUsd: z.number().positive().describe("Most the helper may spend in 24 hours, in USD"),
        hours: z.number().positive().max(720).default(24).describe("How long it may pay; default 24 hours"),
        helper: z.string().optional().describe("G... account of a helper you hired before; leave it out for a new one"),
        end: z.boolean().default(false).describe("true takes the budget back from this helper"),
      },
      async run(args) {
        const p = z
          .object({ perPaymentUsd: z.number().positive(), perDayUsd: z.number().positive(), hours: z.number().positive().max(720).default(24), helper: z.string().optional(), end: z.boolean().default(false) })
          .parse(args);
        if (p.end && !p.helper) throw new Error("Name the helper whose budget ends");
        const own = await client.readContractView<{ expires_at: bigint } | null>(wallet.vaultId, "get_agent_policy", [agentArg]);
        if (!own) throw new Error(`${agent} is not registered on vault ${wallet.vaultId}`);
        await makeSureItExists(client, agent, fetchImpl);
        const made = p.helper ? null : Keypair.random();
        const wanted = BigInt(Math.floor(Date.now() / 1000 + p.hours * 3600));
        const expiresAt = wanted < BigInt(own.expires_at) ? wanted : BigInt(own.expires_at);
        const { txHash } = await setHelper({
          vaultId: wallet.vaultId,
          agentSecret: wallet.agentSecret,
          budget: { helper: p.helper ?? made!.publicKey(), perTxUsd: p.perPaymentUsd, dailyUsd: p.perDayUsd, expiresAt, end: p.end },
          rpcUrl,
          networkPassphrase,
        });
        return {
          helper: p.helper ?? made!.publicKey(),
          ended: p.end,
          validUntil: new Date(Number(expiresAt) * 1000).toISOString(),
          ...(made ? { environmentForTheHelper: { PARSEC_VAULT_ID: wallet.vaultId, PARSEC_AGENT_SECRET: made.secret() } } : {}),
          txHash,
          explorerUrl: `https://stellar.expert/explorer/testnet/tx/${txHash}`,
        };
      },
    },
  ];
}

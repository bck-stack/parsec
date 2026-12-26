import { lookalikeRecipientWarning } from "@parsec/sdk";
import type { Express } from "express";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import type { ServerContext } from "./context.js";
import { VAULT_NAMES } from "./discovery.js";
import type { PropagatingWarningStore } from "./propagating-warning.js";
import { AgentKeyNotConfiguredError, type ExecuteAgentSpendResult, type P30AuthVerification, type RedteamAttack, type RedteamResult, type SimulateSpendResult } from "./relay.js";
import { classifyBlockedSpend, shortErrorCode } from "./webhooks.js";

/** The live demos on Vault Alpha. The REST routes, the MCP tools and the Telegram bot run the same ones, so all of them record and alert alike. */
export interface DemoActions {
  runSimulateSpend(data: { amountXlm: number; recipient?: string }): Promise<SimulateSpendResult>;
  runExecuteAgentSpend(data: { amountXlm: number; recipient?: string }): Promise<ExecuteAgentSpendResult>;
  runRedteam(attack: RedteamAttack): Promise<RedteamResult>;
  runVerifyP30Auth(): Promise<P30AuthVerification>;
}

export function createDemoActions(ctx: ServerContext, warningStore?: PropagatingWarningStore): DemoActions {
  const { config, relay, recordSession, invalidateState, webhooks, counters } = ctx;
  const vaultAlphaId = () => config.deployment.contracts.treasuryVaults[0] ?? "";

  const allowlist = () => (config.deployment.merchantPublicKey ? [config.deployment.merchantPublicKey] : []);
  const withLookalike = <T extends SimulateSpendResult>(result: T): T => {
    if (result.allowed) return result;
    const isUnlisted = result.errorName.endsWith("RecipientNotAllowlisted");
    const warning = isUnlisted ? (result.warning ?? lookalikeRecipientWarning(result.recipient, allowlist())) : result.warning;
    const propagatingWarning = warningStore && result.recipient ? warningStore.getWarning(result.recipient) : undefined;
    return {
      ...result,
      ...(warning ? { warning } : {}),
      ...(propagatingWarning ? { propagatingWarning } : {}),
    };
  };

  async function runSimulateSpend(data: { amountXlm: number; recipient?: string }): Promise<SimulateSpendResult> {
    const result = withLookalike(await relay.simulateSpend(data));
    recordSession({
      kind: "spend_simulation",
      label: `agent_spend simulation ${data.amountXlm} XLM: ${result.allowed ? "ALLOWED" : "BLOCKED"}`,
      function: "agent_spend",
      contract: vaultAlphaId(),
      txHash: "",
      ledger: null,
      cpuInstructions: result.cpuInstructions || null,
      detail: result.allowed ? `usd_e7=${result.usdE7}` : `${result.errorName} (${result.errorCode})${result.warning ? `: ${result.warning}` : ""}`,
    });
    if (!result.allowed) {
      counters.spendBlocks += 1;
      webhooks.emit({
        eventType: classifyBlockedSpend(result.errorName),
        source: "simulate-spend",
        vault: vaultAlphaId(),
        vaultName: VAULT_NAMES[0],
        errorCode: shortErrorCode(result.errorCode),
        errorName: result.errorName,
        summary: `Agent spend of ${data.amountXlm} XLM to ${result.recipient || "the default recipient"} was blocked on-chain by ${result.errorName} (${shortErrorCode(result.errorCode)}).${result.warning ? ` ${result.warning}` : ""}`,
        data: {
          amountXlm: data.amountXlm,
          stroops: result.stroops,
          recipient: result.recipient,
          estimatedUsd: result.estimatedUsd,
          capUsd: result.capUsd,
          ...(result.warning ? { warning: result.warning } : {}),
        },
      });
    }
    return result;
  }

  /**
   * Live agent loop shared by `POST /api/demo/agent-spend` and the `parsec_execute_agent_spend`
   * MCP tool: a spend the on-chain guard rejects is returned (and alerted) without submitting;
   * an allowed spend is submitted on Testnet and returns its transaction hash.
   */
  async function runExecuteAgentSpend(data: { amountXlm: number; recipient?: string }): Promise<ExecuteAgentSpendResult> {
    if (!relay.executeAgentSpend) throw new AgentKeyNotConfiguredError();
    const result = withLookalike(await relay.executeAgentSpend(data).finally(invalidateState));
    recordSession({
      kind: result.executed ? "agent_spend" : "agent_spend_blocked",
      label: `agent_spend ${data.amountXlm} XLM: ${result.executed ? "EXECUTED" : "BLOCKED"}`,
      function: "agent_spend",
      contract: vaultAlphaId(),
      txHash: result.txHash ?? "",
      ledger: null,
      cpuInstructions: result.cpuInstructions || null,
      detail: result.executed ? `usd_e7=${result.usdE7}` : `${result.errorName} (${result.errorCode})${result.warning ? ` ${result.warning}` : ""}`,
      ...(result.explorerUrl ? { explorerUrl: result.explorerUrl } : {}),
    });
    if (!result.executed) {
      counters.spendBlocks += 1;
      webhooks.emit({
        eventType: classifyBlockedSpend(result.errorName),
        source: "agent-spend",
        vault: vaultAlphaId(),
        vaultName: VAULT_NAMES[0],
        errorCode: shortErrorCode(result.errorCode),
        errorName: result.errorName,
        summary: `Agent tried to spend ${data.amountXlm} XLM to ${result.recipient || "the default recipient"}; Vault Alpha blocked it on-chain with ${result.errorName} (${shortErrorCode(result.errorCode)}).${result.warning ? ` ${result.warning}` : ""} Nothing was submitted.`,
        data: {
          amountXlm: data.amountXlm,
          stroops: result.stroops,
          recipient: result.recipient,
          estimatedUsd: result.estimatedUsd,
          capUsd: result.capUsd,
          ...(result.warning ? { warning: result.warning } : {}),
        },
      });
    }
    return result;
  }

  async function runRedteam(attack: RedteamAttack): Promise<RedteamResult> {
    const result = await relay.runRedteam(attack);
    recordSession({
      kind: "redteam_simulation",
      label: `red-team ${attack}: ${result.rejected ? "BLOCKED" : "NOT BLOCKED"}`,
      function: "simulateTransaction",
      contract: vaultAlphaId(),
      txHash: "",
      ledger: null,
      cpuInstructions: null,
      detail: `${result.errorName} (${result.errorCode})`,
    });
    if (result.rejected) {
      counters.redteamBlocks += 1;
      webhooks.emit({
        eventType: classifyBlockedSpend(result.errorName),
        source: "redteam",
        vault: vaultAlphaId(),
        vaultName: VAULT_NAMES[0],
        errorCode: shortErrorCode(result.errorCode),
        errorName: result.errorName,
        summary: `Red-team attack ${attack} was blocked on-chain by ${result.errorName} (${shortErrorCode(result.errorCode)}).`,
        data: { attack, explanation: result.explanation },
      });
    }
    return result;
  }

  async function runVerifyP30Auth() {
    const result = await relay.verifyP30Auth();
    recordSession({
      kind: "p30_auth_verification",
      label: `CustomAccount __check_auth re-verification: ${result.liveRpcVerified ? "VERIFIED" : "NOT VERIFIED"}`,
      function: "__check_auth",
      contract: result.vaultId,
      txHash: result.txHash,
      ledger: result.ledger,
      cpuInstructions: result.liveEnforcingCpuInstructions || null,
      detail: `tx=${result.txStatus} via ${result.txVerifiedVia}; guardian_match=${result.guardianCommitmentMatches}; recording_mode_bug=${result.recordingModeBugConfirmed}`,
    });
    return result;
  }

  return { runSimulateSpend, runExecuteAgentSpend, runRedteam, runVerifyP30Auth };
}

export function registerDemoRoutes(app: Express, ctx: ServerContext, actions: DemoActions): void {
  const { config, relay, rateLimit, recordSession, invalidateState } = ctx;
  const { runSimulateSpend, runExecuteAgentSpend, runRedteam, runVerifyP30Auth } = actions;

  const DepositSchema = z.object({
    muxedId: z.string().regex(/^\d+$/),
    amountStroops: z.string().regex(/^\d+$/),
  });

  app.post("/api/demo/deposit-muxed", rateLimit, async (req, res) => {
    const parsed = DepositSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    }
    try {
      const result = await relay.depositMuxed(parsed.data).finally(invalidateState);
      recordSession({
        kind: "deposit_muxed",
        label: `deposit_muxed (W... #${parsed.data.muxedId})`,
        function: "deposit_muxed",
        contract: config.deployment.contracts.treasuryVaults[0] ?? "",
        txHash: result.txHash,
        ledger: null,
        cpuInstructions: null,
        detail: `amount_stroops=${parsed.data.amountStroops}; to=${result.subAccountW}`,
      });
      return res.status(200).json(result);
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Deposit failed",
      });
    }
  });

  const RedteamSchema = z.object({
    attack: z.enum([
      "over_usd_cap",
      "unlisted_recipient",
      "stale_oracle",
      "divergent_oracle",
      "locked_vault_agent",
    ]),
  });

  app.post("/api/demo/redteam", rateLimit, async (req, res) => {
    const parsed = RedteamSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid attack type" });
    }
    try {
      return res.status(200).json(await runRedteam(parsed.data.attack as RedteamAttack));
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Red-team simulation failed",
      });
    }
  });

  const SimulateSpendSchema = z.object({
    amountXlm: z.number().finite().gt(0).lte(1_000_000),
    recipient: z
      .string()
      .refine((v) => StrKey.isValidEd25519PublicKey(v) || StrKey.isValidContract(v), {
        message: "recipient must be a valid G... account or C... contract address",
      })
      .optional(),
  });

  app.post("/api/demo/simulate-spend", rateLimit, async (req, res) => {
    const parsed = SimulateSpendSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || "Expected amountXlm in (0, 1000000]",
      });
    }
    try {
      return res.status(200).json(await runSimulateSpend(parsed.data));
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Spend simulation failed",
      });
    }
  });

  // Live on-chain loop: bounded to 0.001..50 XLM so the $1 per-tx cap is reachable from both sides.
  const AgentSpendSchema = z.object({
    amountXlm: z.number().finite().gte(0.001).lte(50),
    recipient: SimulateSpendSchema.shape.recipient,
  });

  app.post("/api/demo/agent-spend", rateLimit, async (req, res) => {
    const parsed = AgentSpendSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: parsed.error.issues[0]?.message || "Expected amountXlm in [0.001, 50]",
      });
    }
    try {
      // A blocked spend is still HTTP 200: `executed: false` carries the exact on-chain error.
      return res.status(200).json(await runExecuteAgentSpend(parsed.data));
    } catch (err) {
      return res.status(err instanceof AgentKeyNotConfiguredError ? 503 : 502).json({
        error: err instanceof Error ? err.message : "Agent spend failed",
      });
    }
  });

  app.post("/api/demo/verify-p30-auth", rateLimit, async (_req, res) => {
    try {
      return res.status(200).json(await runVerifyP30Auth());
    } catch (err) {
      return res.status(502).json({
        error: err instanceof Error ? err.message : "Protocol 30 auth verification failed",
      });
    }
  });
}

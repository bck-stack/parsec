import type { Express, Request, Response } from "express";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import type { ServerContext } from "./context.js";
import { FIXED_TEXT_SOURCE } from "./mpp-routes.js";
import { buildPayeeReport } from "./payee-report.js";
import {
  PAYMENT_REQUIRED_HEADER,
  PAYMENT_RESPONSE_HEADER,
  type ParsecX402Facilitator,
  X402_MAX_UNITS,
  X402_NETWORK,
  X402_UNIT_PRICE_STROOPS,
  buildX402Requirements,
  decodePaymentSignatureHeader,
  encodePaymentResponseHeader,
  isStellarAddress,
  paymentRequiredFor,
  sameRequirements,
} from "./x402.js";

/**
 * The x402 v2 resources this API sells. An agent pays the merchant from a Parsec wallet with a
 * `SAC.transfer` its own key signed. The wallet's `__check_auth` applies the owner's limits;
 * `@x402/stellar` verifies and settles on Testnet.
 */
export function registerX402Routes(app: Express, ctx: ServerContext, getX402Facilitator: () => ParsecX402Facilitator | null): void {
  const { config, relay, rateLimit, requestOrigin, recordSession, invalidateState, counters, writeMetered } = ctx;

  const X402Schema = z.object({
    units: z.number().int().min(1).max(X402_MAX_UNITS).optional(),
    prompt: z.string().max(500).optional(),
  });

  /** Sells one x402 resource: challenge, verify, produce the answer, settle. Nothing is charged when `produce` fails. */
  async function sellX402(
    req: Request,
    res: Response,
    offer: { path: string; units: number; description: string; produce: () => Promise<Record<string, unknown>> }
  ) {
    const { xlmSacId, x402VaultId } = config.deployment.contracts;
    const merchant = config.deployment.merchantPublicKey;
    if (!isStellarAddress(merchant) || !xlmSacId) {
      return res.status(503).json({ error: "x402 merchant or XLM SAC is not configured in deployments/testnet.json" });
    }
    const { units, description } = offer;
    const facilitator = getX402Facilitator();
    const requirements = await buildX402Requirements({
      xlmSacId,
      payTo: merchant,
      units,
      facilitatorExtra: facilitator?.getExtra(X402_NETWORK) ?? { areFeesSponsored: true },
      vaultHint: x402VaultId,
    });
    const url = `${requestOrigin(req)}${offer.path}`;
    const challenge402 = (error: string, extra: Record<string, unknown> = {}) => {
      const pr = paymentRequiredFor({ url, description, requirements, error });
      res.setHeader(PAYMENT_REQUIRED_HEADER, pr.header);
      res.setHeader("Cache-Control", "no-store");
      return res.status(402).json({ ...pr.body, ...extra });
    };
    const header = req.header("payment-signature") ?? req.header("x-payment");
    if (!header) return challenge402("PAYMENT-SIGNATURE header is required");
    let payload: ReturnType<typeof decodePaymentSignatureHeader>;
    try {
      payload = decodePaymentSignatureHeader(header);
    } catch {
      return challenge402("Malformed PAYMENT-SIGNATURE header");
    }
    if (!payload?.accepted || !sameRequirements(payload.accepted, requirements)) {
      return challenge402("Payment payload does not match these payment requirements");
    }
    if (!facilitator) {
      return res.status(503).json({ error: "x402 settlement is not configured on this API (PARSEC_FEE_PAYER_SECRET)" });
    }
    const verdict = await facilitator.verify(payload, requirements);
    if (!verdict.isValid) {
      const contractError =
        verdict.invalidReason === "invalid_exact_stellar_payload_simulation_failed"
          ? await facilitator.explainSimulationFailure(payload)
          : null;
      if (contractError) counters.spendBlocks += 1;
      recordSession({
        kind: "x402_blocked",
        label: `x402 payment refused (${contractError?.qualifiedName ?? verdict.invalidReason})`,
        function: "transfer",
        contract: xlmSacId,
        txHash: "",
        ledger: null,
        cpuInstructions: null,
        detail: `payer=${verdict.payer ?? "?"}; amount_stroops=${requirements.amount}; reason=${verdict.invalidReason}`,
      });
      return challenge402(verdict.invalidReason ?? "verification_failed", {
        verify: verdict,
        contractError,
        blockedOnChain: Boolean(contractError && contractError.code > 0),
      });
    }
    let product: Record<string, unknown>;
    try {
      product = await offer.produce();
    } catch (err) {
      return res.status(502).json({ error: `Nothing was charged: ${err instanceof Error ? err.message : "the service failed"}` });
    }
    const before = x402VaultId && relay.getVaultBuckets ? await relay.getVaultBuckets(x402VaultId).catch(() => null) : null;
    const settle = await facilitator.settle(payload, requirements);
    res.setHeader(PAYMENT_RESPONSE_HEADER, encodePaymentResponseHeader(settle));
    if (!settle.success) {
      return challenge402(settle.errorReason ?? "settlement_failed", { settle });
    }
    invalidateState();
    const after = x402VaultId && relay.getVaultBuckets ? await relay.getVaultBuckets(x402VaultId).catch(() => null) : null;
    recordSession({
      kind: "x402_payment",
      label: `x402 payment settled (${requirements.amount} stroops -> merchant)`,
      function: "transfer",
      contract: xlmSacId,
      txHash: settle.transaction,
      ledger: null,
      cpuInstructions: null,
      detail: `payer=${settle.payer ?? verdict.payer}; pay_to=${merchant}; amount_stroops=${requirements.amount}`,
    });
    return res.status(200).json({
      ok: true,
      x402Version: payload.x402Version,
      ...product,
      payment: {
        payer: settle.payer ?? verdict.payer ?? null,
        payTo: merchant,
        asset: requirements.asset,
        amountStroops: requirements.amount,
        network: settle.network,
        txHash: settle.transaction,
        explorerUrl: `https://stellar.expert/explorer/testnet/tx/${settle.transaction}`,
      },
      buckets: { before, after },
    });
  }

  const unitPrice = `${Number(X402_UNIT_PRICE_STROOPS) / 1e7} XLM`;
  app.post("/api/x402/agent-service", rateLimit, async (req, res) => {
    const parsed = X402Schema.safeParse(req.body ?? {});
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    }
    const units = parsed.data.units ?? 1;
    const prompt = parsed.data.prompt?.trim() || "Summarize the Parsec agent spend firewall";
    return sellX402(req, res, {
      path: "/api/x402/agent-service",
      units,
      description: `Parsec agent service: ${units} unit(s) at ${unitPrice}, x402 exact on ${X402_NETWORK}`,
      produce: async () => {
        const written = await writeMetered(prompt, 60);
        return {
          service: {
            units,
            source: written ? "hosted language model" : FIXED_TEXT_SOURCE,
            model: written?.model ?? null,
            result: written?.words.join(" ") ?? "Parsec caps every agent payment on-chain before the token moves.",
          },
        };
      },
    });
  });

  const PayeeReportSchema = z.object({ address: z.string().trim().refine((a) => StrKey.isValidEd25519PublicKey(a), "address must be a Stellar account (G...)") });

  /** Paid facts about a Stellar account. The live agent buys this before it answers questions about an address. */
  app.post("/api/x402/payee-report", rateLimit, async (req, res) => {
    const parsed = PayeeReportSchema.safeParse(req.body ?? {});
    if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    const { address } = parsed.data;
    return sellX402(req, res, {
      path: "/api/x402/payee-report",
      units: 1,
      description: `Report about ${address} from Stellar Testnet: age, balance, activity and warnings. ${unitPrice}, x402 exact on ${X402_NETWORK}`,
      produce: async () => ({ report: await buildPayeeReport({ address, horizonUrl: config.horizonUrl || "https://horizon-testnet.stellar.org" }) }),
    });
  });
}

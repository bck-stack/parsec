import type { Express } from "express";
import { z } from "zod";
import type { ServerContext } from "./context.js";
import { VAULT_NAMES } from "./discovery.js";
import { WEBHOOK_SIGNATURE_HEADER } from "./webhooks.js";

/** Signed alerts: the list, a check of a signature, and a test alert. */
export function registerWebhookRoutes(app: Express, ctx: ServerContext): void {
  const { config, rateLimit, requestOrigin, webhooks, getMeteringPriceUsd } = ctx;

  app.get("/api/webhooks/events", (req, res) => {
    const events = webhooks.list();
    res.setHeader("Cache-Control", "no-store");
    res.status(200).json({
      count: events.length,
      events,
      verification: webhooks.metadata(requestOrigin(req)),
    });
  });

  const WebhookVerifySchema = z.object({
    payloadJson: z.string().min(1).max(65_536),
    signatureHeader: z.string().min(1).max(256),
  });

  app.post("/api/webhooks/verify", rateLimit, (req, res) => {
    const parsed = WebhookVerifySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({
        error: "Expected { payloadJson: string (max 64 KiB), signatureHeader: \"sha256=<hex>\" }",
      });
    }
    const result = webhooks.signer.verify(parsed.data.payloadJson, parsed.data.signatureHeader);
    return res.status(200).json({ ...result, algorithm: "HMAC-SHA256", header: WEBHOOK_SIGNATURE_HEADER });
  });

  app.post("/api/webhooks/test", rateLimit, async (_req, res) => {
    const xlmPriceUsd = await getMeteringPriceUsd();
    const amountXlm = 20;
    const estimatedUsd = xlmPriceUsd === null ? null : Number((amountXlm * xlmPriceUsd).toFixed(6));
    const event = webhooks.emit({
      eventType: "policy.cap_exceeded",
      source: "test",
      test: true,
      vault: config.deployment.contracts.treasuryVaults[0] ?? "",
      vaultName: VAULT_NAMES[0],
      errorCode: "#13",
      errorName: "TreasuryError::PerTxCapExceeded",
      summary: `Synthetic test alert: an agent spend of ${amountXlm} XLM${
        estimatedUsd === null ? "" : ` (about $${estimatedUsd.toFixed(2)})`
      } exceeds the $1.00 per-transaction cap on Vault Alpha. Nothing was simulated or submitted.`,
      data: { amountXlm, capUsd: 1, xlmPriceUsd, estimatedUsd, synthetic: true },
    });
    res.setHeader(WEBHOOK_SIGNATURE_HEADER, event.signatureHeader);
    return res.status(201).json({ event, verification: webhooks.metadata(requestOrigin(_req)) });
  });
}

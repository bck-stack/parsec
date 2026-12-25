import crypto from "node:crypto";
import { STELLAR_PUBLIC, STELLAR_TESTNET, TESTNET_SECOND_RPC_URL } from "@parsec/sdk";
import type { NextFunction, Request, Response } from "express";

/**
 * HTTP security headers.
 *
 * The Mission Control SPA (and every API response) gets a strict `default-src 'self'` policy
 * with no external or inline scripts. Framing is limited to this origin and Telegram's web
 * clients so the SPA can run as a Telegram Mini App inside web.telegram.org.
 *
 * The offline recovery signer (`/recovery`, `/api/recovery-html`) is never frameable and may
 * load nothing at all: `default-src 'none'`, only its own inline script and style (pinned by
 * SHA-256 hash), `frame-ancestors 'none'` and `X-Frame-Options: DENY`.
 */

export const TELEGRAM_FRAME_ANCESTORS = "'self' https://web.telegram.org https://*.telegram.org";

export const SPA_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  // Tailwind ships as a built stylesheet; React may still inject <style> elements at runtime.
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  // The ledger check and the address view run in the visitor's browser and ask Stellar's public servers.
  `connect-src 'self' ${STELLAR_TESTNET.rpcUrl} ${TESTNET_SECOND_RPC_URL} ${STELLAR_TESTNET.horizonUrl} ${STELLAR_PUBLIC.horizonUrl}`,
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  `frame-ancestors ${TELEGRAM_FRAME_ANCESTORS}`,
].join("; ");

/** The proof worker compiles its circuit and loads nothing: what it proves about cannot leave it. */
export const PROVER_CSP = "default-src 'none'; script-src 'self' 'wasm-unsafe-eval'";
const PROVER_PATH = "/assets/limits.worker-";

/** Paths that serve the offline recovery signer and must never be framed. */
export const RECOVERY_PATHS = ["/recovery", "/api/recovery-html"] as const;

const sha256Source = (content: string) => `'sha256-${crypto.createHash("sha256").update(content, "utf8").digest("base64")}'`;

/** CSP for the self-contained recovery page, allowing only its exact inline `<script>` and `<style>` blocks. */
export function recoveryCsp(html: string | null): string {
  const scripts = html ? [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => sha256Source(m[1]!)) : [];
  const styles = html ? [...html.matchAll(/<style>([\s\S]*?)<\/style>/g)].map((m) => sha256Source(m[1]!)) : [];
  return [
    "default-src 'none'",
    `script-src ${scripts.length ? scripts.join(" ") : "'none'"}`,
    `style-src ${styles.length ? styles.join(" ") : "'none'"}`,
    "connect-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join("; ");
}

export function isRecoveryPath(p: string): boolean {
  const clean = p.replace(/\/+$/, "") || "/";
  return (RECOVERY_PATHS as readonly string[]).includes(clean);
}

/** Applies the recovery lockdown headers to one response. */
export function setRecoveryHeaders(res: Response, html: string | null): void {
  res.setHeader("Content-Security-Policy", recoveryCsp(html));
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cross-Origin-Opener-Policy", "same-origin");
}

/** Global middleware: SPA policy everywhere, recovery lockdown on the recovery paths. */
export function securityHeaders(loadRecoveryHtml: () => string | null) {
  return (req: Request, res: Response, next: NextFunction) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
    if (isRecoveryPath(req.path)) {
      setRecoveryHeaders(res, loadRecoveryHtml());
    } else {
      res.setHeader("Content-Security-Policy", req.path.startsWith(PROVER_PATH) ? PROVER_CSP : SPA_CSP);
    }
    next();
  };
}

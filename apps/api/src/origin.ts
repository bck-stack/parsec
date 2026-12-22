/** Public Telegram bot backed by the live Parsec API. */
export const TELEGRAM_BOT_HANDLE = "@parsec_treasury_bot";
export const TELEGRAM_BOT_URL = "https://t.me/parsec_treasury_bot";

/** Default local origin used in the on-disk docs (`llms.txt`, `skill.md`). */
export const LOCAL_DOC_ORIGIN = "http://127.0.0.1:8787";

const HOST_RE = /^(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;

export interface OriginRequest {
  protocol: string;
  get(name: string): string | undefined;
}

/**
 * Normalizes a configured public origin (`PARSEC_PUBLIC_ORIGIN`) to `scheme://host[:port]`.
 * Returns null for anything that is not an absolute http(s) origin without credentials.
 */
export function normalizePublicOrigin(value: string | undefined): string | null {
  const raw = (value ?? "").trim();
  if (!raw) return null;
  try {
    const u = new URL(raw);
    if ((u.protocol !== "https:" && u.protocol !== "http:") || u.username || u.password) return null;
    if (!HOST_RE.test(u.host)) return null;
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * Public origin of a request. A valid configured `publicOrigin` (`PARSEC_PUBLIC_ORIGIN`) wins.
 * Otherwise, behind a TLS-terminating proxy (Render, a load balancer) the socket is plain HTTP,
 * so `https` wins whenever `X-Forwarded-Proto` lists it, Express already resolved
 * `req.protocol` to it, or the host is a Render service (always served over HTTPS).
 * A malformed Host header falls back to the local default instead of being reflected.
 */
export function resolveRequestOrigin(req: OriginRequest, config?: { publicOrigin?: string }): string {
  const configured = normalizePublicOrigin(config?.publicOrigin);
  if (configured) return configured;
  const rawHost = (req.get("host") ?? "").trim();
  const host = HOST_RE.test(rawHost) ? rawHost : "127.0.0.1";
  const forwardedProto = (req.get("x-forwarded-proto") ?? "").toLowerCase();
  const hostname = host.replace(/:\d+$/, "").toLowerCase();
  const https =
    forwardedProto.split(",").some((p) => p.trim() === "https") ||
    req.protocol === "https" ||
    hostname.endsWith(".onrender.com");
  return `${https ? "https" : "http"}://${host}`;
}

/** Rewrites the local example origin in a served doc to the live request origin. */
export function rewriteDocOrigin(text: string, origin: string): string {
  if (origin === LOCAL_DOC_ORIGIN) return text;
  return text.split(LOCAL_DOC_ORIGIN).join(origin);
}

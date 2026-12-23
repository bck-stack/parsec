/**
 * Language model gateway for the Parsec API, on Cloudflare Workers AI.
 *
 * It holds no secret. The API signs every request with an Ed25519 key derived from its own server
 * secret; this Worker only knows the public key (`CALLER_PK_HEX` in wrangler.jsonc), so nobody else
 * can spend the model quota. Requests and answers use the OpenAI chat completions shape.
 * `POST /v1/errors` takes the API's signed error events and passes them on to Sentry (`SENTRY_DSN`).
 */
const MAX_BODY_BYTES = 24_000;
const MAX_TOKENS = 400;
const MAX_CLOCK_SKEW_SECS = 60;
/** Tried in order. Small models keep a full day of demo traffic inside the free Workers AI allowance. */
const MODELS = ["@cf/daily-co/phonellm-mini-alpha-2", "@cf/ibm-granite/granite-4.0-h-micro", "@cf/openai/gpt-oss-20b"];

const hexToBytes = (hex) => Uint8Array.from(hex.match(/../g) ?? [], (b) => parseInt(b, 16));
const bytesToHex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** `Authorization: Parsec-Signature <unix seconds>.<signature hex>` over `parsec-model-v1`, the time and the body hash. */
export async function verifyCaller(header, body, callerPkHex, nowSecs) {
  const m = /^Parsec-Signature (\d{10})\.([0-9a-f]{128})$/.exec(header ?? "");
  if (!m || Math.abs(nowSecs - Number(m[1])) > MAX_CLOCK_SKEW_SECS) return false;
  const digest = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", body)));
  const key = await crypto.subtle.importKey("raw", hexToBytes(callerPkHex), "Ed25519", false, ["verify"]);
  return crypto.subtle.verify("Ed25519", key, hexToBytes(m[2]), new TextEncoder().encode(`parsec-model-v1\n${m[1]}\n${digest}`));
}

/** Workers AI answers either in the OpenAI shape or as `{ response, tool_calls }`, depending on the model. */
export function normalize(out) {
  const msg = out?.choices?.[0]?.message ?? { content: out?.response, tool_calls: out?.tool_calls };
  const content = typeof msg.content === "string" ? msg.content.replace(/<think>[\s\S]*?<\/think>/g, "").trim() : "";
  const toolCalls = (msg.tool_calls ?? []).map((c, i) => {
    const args = c.function?.arguments ?? c.arguments ?? {};
    return {
      id: c.id ?? `call_${i}`,
      type: "function",
      function: { name: c.function?.name ?? c.name ?? "", arguments: typeof args === "string" ? args : JSON.stringify(args) },
    };
  });
  return content || toolCalls.length ? { role: "assistant", content, tool_calls: toolCalls } : null;
}

/** The OpenAI shape allows `content: null` next to `tool_calls`; the second and third model accept only text. */
export const withTextContent = (messages) => messages.map((m) => ({ ...m, content: m?.content ?? "" }));

async function forwardError(event, dsn) {
  const u = new URL(dsn);
  const res = await fetch(`${u.origin}/api/${u.pathname.slice(1)}/envelope/?sentry_version=7&sentry_key=${u.username}`, {
    method: "POST",
    headers: { "content-type": "application/x-sentry-envelope" },
    body: `${JSON.stringify({ event_id: event.event_id })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}\n`,
  });
  return json(res.ok ? 202 : 502, { status: res.status });
}

export default {
  async fetch(request, env) {
    const { pathname } = new URL(request.url);
    if (request.method !== "POST" || !["/v1/chat/completions", "/v1/errors"].includes(pathname)) return json(404, { error: "not found" });
    const body = await request.arrayBuffer();
    if (body.byteLength > MAX_BODY_BYTES) return json(413, { error: "request too large" });
    if (!(await verifyCaller(request.headers.get("authorization"), body, env.CALLER_PK_HEX, Math.floor(Date.now() / 1000)))) {
      return json(401, { error: "unknown caller" });
    }
    if (!(await env.LIMIT.limit({ key: pathname })).success) return json(429, { error: "busy" });
    let input;
    try {
      input = JSON.parse(new TextDecoder().decode(body));
    } catch {
      return json(400, { error: "invalid JSON" });
    }
    if (pathname === "/v1/errors") return env.SENTRY_DSN ? forwardError(input, env.SENTRY_DSN) : json(404, { error: "error reporting is not configured" });
    if (!Array.isArray(input.messages) || input.messages.length === 0) return json(400, { error: "messages is required" });
    const params = {
      messages: withTextContent(input.messages),
      temperature: Number(input.temperature ?? 0),
      max_tokens: Math.min(Number(input.max_tokens) || MAX_TOKENS, MAX_TOKENS),
      ...(Array.isArray(input.tools) && input.tools.length ? { tools: input.tools } : {}),
    };
    const failures = [];
    for (const model of MODELS.includes(input.model) ? [input.model] : MODELS) {
      try {
        const message = normalize(await env.AI.run(model, params));
        if (message) {
          if (failures.length) console.warn(failures.join(" | "));
          return json(200, { model, choices: [{ index: 0, message }], ...(failures.length ? { failures } : {}) });
        }
        failures.push(`${model}: empty`);
      } catch (e) {
        failures.push(`${model}: ${String(e?.message ?? e).slice(0, 160)}`);
      }
    }
    console.error(failures.join(" | "));
    return json(503, { error: "no model answered" });
  },
};

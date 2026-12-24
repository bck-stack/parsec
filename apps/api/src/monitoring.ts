import { createHmac, randomBytes } from "node:crypto";
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { signModelRequest } from "./server-keys.js";

/**
 * Optional error reporting to Sentry: directly when `SENTRY_DSN` is set, otherwise from the hosted
 * server through the signed gateway (services/model), and off everywhere else.
 *
 * Reported: crashes, every `console.warn` and `console.error` line, every API answer of 400 and
 * above, and the errors the browser sends to `POST /api/client-errors`. A failed answer
 * also names the client, the country and a daily visitor code. Request bodies, other headers, IP
 * addresses and query strings are never sent, and secrets are masked before an event leaves the
 * process. The same problem is sent at most once per 10 minutes; the next event carries the count.
 */
export type ReportLevel = "fatal" | "error" | "warning";

export interface Report {
  level: ReportLevel;
  message: string;
  error?: unknown;
  /** Where it happened, for example `GET /api/state`. */
  where?: string;
  tags?: Record<string, string>;
  /** Groups repeats of the same problem; the message without its numbers when omitted. */
  key?: string;
}

const REPEAT_WINDOW_MS = 10 * 60_000;
const MAX_EVENTS_PER_HOUR = 120;
const SECRET_NAME = /(SECRET|SEED|TOKEN|PASSKEY|PRIVATE|API_KEY)/;

/** `at fn (file:line:col)` lines of a V8 stack as Sentry frames, oldest call first. */
function stackFrames(stack: string): Array<Record<string, unknown>> {
  return stack
    .split("\n")
    .map((line) => /^\s*at (?:(.+?) \()?(.+?):(\d+):(\d+)\)?$/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ function: m[1] ?? "?", filename: m[2], lineno: Number(m[3]), colno: Number(m[4]), in_app: !m[2]!.includes("node_modules") && !m[2]!.startsWith("node:") }))
    .reverse()
    .slice(-50);
}

export class ErrorReporter {
  private readonly send: (event: { event_id: string }) => Promise<globalThis.Response>;
  private readonly secrets: string[];
  private readonly seen = new Map<string, { at: number; repeats: number }>();
  private readonly pending = new Set<Promise<unknown>>();
  private hour = { startedAt: 0, sent: 0 };

  constructor(
    private readonly opts: {
      /** Sentry DSN, or the signed gateway that holds it. */
      target: string | { url: string; authorize: (body: string) => string };
      release?: string;
      environment?: string;
      env?: NodeJS.ProcessEnv;
      fetchImpl?: typeof fetch;
      now?: () => number;
    }
  ) {
    const post = (url: string, headers: Record<string, string>, body: string) =>
      (opts.fetchImpl ?? fetch)(url, { method: "POST", headers, body, signal: AbortSignal.timeout(5_000) });
    if (typeof opts.target === "string") {
      const dsn = new URL(opts.target);
      const url = `${dsn.origin}/api/${dsn.pathname.slice(1)}/envelope/?sentry_version=7&sentry_key=${dsn.username}`;
      this.send = (event) =>
        post(url, { "content-type": "application/x-sentry-envelope" }, `${JSON.stringify({ event_id: event.event_id })}\n${JSON.stringify({ type: "event" })}\n${JSON.stringify(event)}\n`);
    } else {
      const { url, authorize } = opts.target;
      this.send = (event) => {
        const body = JSON.stringify(event);
        return post(url, { "content-type": "application/json", authorization: authorize(body) }, body);
      };
    }
    this.secrets = Object.entries(opts.env ?? {})
      .filter(([name, value]) => SECRET_NAME.test(name) && (value?.length ?? 0) >= 12)
      .map(([, value]) => value!);
  }

  scrub(text: string): string {
    let out = text;
    for (const secret of this.secrets) out = out.split(secret).join("[secret]");
    return out.replace(/\bS[A-Z2-7]{55}\b/g, "[secret]").replace(/\bbot\d+:[\w-]+/g, "bot[secret]");
  }

  /** Returns whether an event was sent (false for a repeat inside the window). */
  report(r: Report): boolean {
    const now = (this.opts.now ?? Date.now)();
    const key = `${r.where ?? ""}|${r.key ?? r.message.replace(/\d+/g, "0").slice(0, 200)}`;
    const last = this.seen.get(key);
    if (last && now - last.at < REPEAT_WINDOW_MS) {
      last.repeats++;
      return false;
    }
    if (now - this.hour.startedAt >= 3_600_000) this.hour = { startedAt: now, sent: 0 };
    if (this.hour.sent >= MAX_EVENTS_PER_HOUR) return false;
    this.hour.sent++;
    if (this.seen.size > 1_000) this.seen.clear();
    this.seen.set(key, { at: now, repeats: 0 });

    const message = this.scrub(r.message).slice(0, 2_000);
    const stack = r.error instanceof Error ? r.error.stack : undefined;
    const event = {
      event_id: crypto.randomUUID().replace(/-/g, ""),
      timestamp: now / 1_000,
      platform: "node",
      level: r.level,
      release: this.opts.release,
      environment: this.opts.environment,
      transaction: r.where,
      fingerprint: [key],
      tags: r.tags,
      extra: last?.repeats ? { repeatsSinceLastEvent: last.repeats } : undefined,
      ...(stack
        ? { exception: { values: [{ type: (r.error as Error).name, value: message, stacktrace: { frames: stackFrames(this.scrub(stack)) } }] } }
        : { message: { formatted: message } }),
    };
    const sending = this.send(event)
      .then((res) => {
        if (!res.ok) process.stderr.write(`[monitoring] event refused: HTTP ${res.status}\n`);
      })
      .catch((e: unknown) => void process.stderr.write(`[monitoring] event not sent: ${e instanceof Error ? e.message : String(e)}\n`))
      .finally(() => this.pending.delete(sending));
    this.pending.add(sending);
    return true;
  }

  async flush(): Promise<void> {
    await Promise.all(this.pending);
  }
}

export function reporterFromEnv(env: NodeJS.ProcessEnv, config: { modelGatewayUrl?: string; feePayerSecret: string }): ErrorReporter | undefined {
  const { modelGatewayUrl, feePayerSecret } = config;
  const gateway =
    env.RENDER && modelGatewayUrl && feePayerSecret
      ? { url: new URL("/v1/errors", modelGatewayUrl).toString(), authorize: (body: string) => signModelRequest(feePayerSecret, body) }
      : undefined;
  const target = env.SENTRY_DSN?.trim() || gateway;
  if (!target) return undefined;
  return new ErrorReporter({ target, env, release: env.RENDER_GIT_COMMIT, environment: env.RENDER ? "production" : "development" });
}

const asText = (v: unknown) => (v instanceof Error ? v.message : typeof v === "string" ? v : JSON.stringify(v));

/** Reports crashes and console warnings and errors. A crash still ends the process, as Node does by default. */
export function reportProcessErrors(reporter: ErrorReporter): void {
  for (const [method, level] of [["warn", "warning"], ["error", "error"]] as const) {
    const print = console[method].bind(console);
    console[method] = (...args: unknown[]) => {
      print(...args);
      reporter.report({ level, message: args.map(asText).join(" "), error: args.find((a) => a instanceof Error), tags: { source: `console.${method}` } });
    };
  }
  const crash = (source: string) => (error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    reporter.report({ level: "fatal", message: asText(error), error, tags: { source } });
    void reporter.flush().finally(() => process.exit(1));
  };
  process.on("uncaughtException", crash("uncaughtException"));
  process.on("unhandledRejection", crash("unhandledRejection"));
}

/** The route of a request without ids or query, for example `GET /api/invoices/:id`. */
export function routeName(req: Request): string {
  const route = typeof req.route?.path === "string" && !req.route.path.includes("*") ? `${req.baseUrl}${req.route.path}` : req.originalUrl.split("?")[0]!;
  return `${req.method} ${route.replace(/\/(?:\d+|[A-Z0-9]{40,}|[0-9a-f-]{32,})(?=\/|$)/g, "/:id").slice(0, 160)}`;
}

const VISITOR_KEY = randomBytes(16);

/** Who sent a request: client, country, the site it came from, and a visitor code that changes every day and at every restart. */
export function requestOrigin(req: Request, now = Date.now()): { visitor: string; client: string; country?: string; from?: string } {
  const header = (name: string, max: number) => String(req.headers[name] ?? "").slice(0, max);
  const visitor = createHmac("sha256", VISITOR_KEY).update(`${new Date(now).toISOString().slice(0, 10)}|${req.ip ?? ""}`).digest("hex").slice(0, 10);
  const country = header("cf-ipcountry", 2);
  const from = /^https?:\/\/[^/?#]+/.exec(header("origin", 200) || header("referer", 200))?.[0];
  return { visitor, client: header("user-agent", 180) || "none", ...(country ? { country } : {}), ...(from ? { from } : {}) };
}

/**
 * Prints one JSON line for every page view and API call: time, method, path, status, duration and
 * `requestOrigin`. A visitor who left before the answer is logged as 499. Never the IP address, the query string or a body. Assets and healthy health checks are left out.
 */
export function logRequests(print: (line: string) => void = (line) => void process.stdout.write(`${line}\n`)): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const started = Date.now();
    const path = req.originalUrl.split("?")[0]!.slice(0, 200);
    const origin = requestOrigin(req, started);
    res.on("close", () => {
      if (path.startsWith("/assets/") || (path === "/api/health" && res.statusCode < 400)) return;
      print(JSON.stringify({ log: "request", at: new Date(started).toISOString(), method: req.method, path, status: res.headersSent ? res.statusCode : 499, ms: Date.now() - started, ...origin }));
    });
    next();
  };
}

/** After this long a visitor who leaves without an answer has given up on it. */
const GAVE_UP_MS = 10_000;

/**
 * Reports every answer of 400 and above, also when the visitor left before it was ready, and every visitor
 * who gave up waiting. A 402 is a price quote, so it counts only when a payment was attached.
 */
export function reportFailedResponses(reporter: ErrorReporter, gaveUpMs = GAVE_UP_MS): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    const started = Date.now();
    let answer: unknown;
    let left = false;
    const json = res.json.bind(res);
    res.json = (body: unknown) => {
      answer = body;
      const out = json(body);
      if (left) reportAnswer();
      return out;
    };
    res.on("finish", () => {
      if (!left) reportAnswer();
    });
    res.on("close", () => {
      if (res.writableFinished) return;
      left = true;
      const waited = Date.now() - started;
      if (res.headersSent || waited < gaveUpMs) return;
      reporter.report({ level: "warning", message: `the visitor left after ${Math.round(waited / 1_000)} s without an answer`, where: routeName(req), tags: { source: "gave-up", ...requestOrigin(req) } });
    });
    const reportAnswer = () => {
      const status = res.statusCode;
      if (status < 400) return;
      if (status === 402 && !req.headers["payment-signature"] && !req.headers["x-payment"] && !req.headers.authorization) return;
      const body = answer as { error?: unknown; code?: unknown } | undefined;
      const reason = body?.error === undefined ? "" : `: ${asText(body.error)}`;
      reporter.report({
        level: status >= 500 ? "error" : "warning",
        message: `HTTP ${status}${reason}`,
        error: res.locals.error,
        where: routeName(req),
        tags: { source: "response", status: String(status), ...requestOrigin(req), ...(body?.code ? { code: String(body.code) } : {}) },
      });
    };
    next();
  };
}

/** `POST /api/client-errors`: what the web app caught in the browser. Answers 204 whether or not reporting is on. */
export function clientErrors(reporter: ErrorReporter | undefined): RequestHandler {
  return (req: Request, res: Response) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const text = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
    const message = text(b.message, 500);
    if (message) {
      const error = new Error(message);
      error.name = text(b.name, 60) || "BrowserError";
      error.stack = text(b.stack, 4_000);
      reporter?.report({
        level: "error",
        message,
        error: error.stack ? error : undefined,
        where: `browser ${text(b.page, 120).split(/[?#]/)[0]}`,
        tags: { source: `browser.${text(b.source, 30)}`, browser: text(req.headers["user-agent"], 180) },
      });
    }
    res.status(204).end();
  };
}

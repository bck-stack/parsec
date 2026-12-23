import { useCallback, useEffect, useState } from "react";
import { WEBHOOK_SIGNATURE_HEADER } from "@parsec/sdk/browser";
import { shortHash } from "../format.js";
import type { UiMode } from "../copy.js";

interface WebhookEvent {
  id: string;
  eventType: string;
  timestamp: string;
  source: string;
  test: boolean;
  vault: string;
  vaultName: string;
  errorCode: string;
  errorName: string;
  summary: string;
  payloadJson: string;
  signatureHeader: string;
}

interface WebhookVerification {
  algorithm: string;
  header: string;
  keySource: "env" | "ephemeral";
  keyFingerprint: string;
}

type VerifyState = { status: "idle" } | { status: "busy" } | { status: "done"; valid: boolean; tampered: boolean; reason: string };

const POLL_MS = 10_000;
const VISIBLE_EVENTS = 6;

/** Two-space pretty print for reading; falls back to the raw text if it is not valid JSON. */
function prettyJson(raw: string): string {
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}

/**
 * The HMAC covers the exact compact bytes the API signed. An untouched pretty view maps back to those
 * bytes; an edited view is re-serialized compactly (whitespace is not content), and invalid JSON is
 * sent as typed so it fails verification.
 */
function signedBodyFor(view: string, original: string): string {
  if (view === prettyJson(original)) return original;
  try {
    return JSON.stringify(JSON.parse(view));
  } catch {
    return view;
  }
}

function eventTone(type: string): string {
  if (type.startsWith("fleet.restored")) return "border-[#10B981]/50 bg-[#10B981]/10 text-[#10B981]";
  if (type.startsWith("fleet.") || type.startsWith("oracle.")) return "border-[#F59E0B]/50 bg-[#F59E0B]/10 text-[#F59E0B]";
  return "border-[#EF4444]/50 bg-[#EF4444]/10 text-[#EF4444]";
}

/** Plain-English reason per Rust error variant (the part after `Domain::`). */
const PLAIN_ERROR_REASONS: Record<string, string> = {
  PerTxCapExceeded: "over per-payment cap",
  DailyCapExceeded: "over daily cap",
  UsdCapExceeded: "over dollar cap",
  RecipientNotAllowlisted: "recipient not on the allowlist",
  VelocityLimitExceeded: "paying too often",
  OracleCheckFailed: "price check failed",
  InsufficientQuorum: "not enough price sources",
  OracleDivergence: "price sources disagree",
  OracleNotFound: "no price feed for this asset",
  FleetEmergencyLockdown: "fleet kill switch is on",
  VaultLockedDown: "vault is locked",
  AgentNotFound: "unknown agent",
  AgentRevokedOrExpired: "agent revoked or expired",
  DelegateNotAuthorized: "agent not authorized",
  PqAuthFailed: "signature check failed",
  InvalidNonce: "stale or replayed request",
  InvalidAmount: "invalid amount",
  InsufficientBucketBalance: "not enough funds",
};

const QUALIFIED_ERROR_RE = /\b[A-Z][A-Za-z]*Error::([A-Za-z]+)\b/g;

function plainReason(errorName: string): string {
  if (errorName === "SorobanHostError") return "rejected by the network";
  const variant = errorName.includes("::") ? errorName.slice(errorName.lastIndexOf("::") + 2) : errorName;
  return PLAIN_ERROR_REASONS[variant] ?? "rejected by the contract";
}

/** `Blocked: over per-payment cap (#13)`; the lockdown alert reads as a state change, not a block. */
function plainErrorLabel(ev: Pick<WebhookEvent, "eventType" | "errorCode" | "errorName">): string {
  const code = /^#\d+$/.test(ev.errorCode) ? ` (${ev.errorCode})` : "";
  if (ev.eventType === "fleet.lockdown_activated") return `Kill switch on: agent payments rejected${code}`;
  return `Blocked: ${plainReason(ev.errorName)}${code}`;
}

/** Rewrites the API summary without enum paths, attack ids or spec numbers. The signed payload is untouched. */
function plainSummary(ev: Pick<WebhookEvent, "summary" | "errorName">): string {
  return ev.summary
    .replace(/ by ([A-Z][A-Za-z]*Error::[A-Za-z]+|SorobanHostError|ContractError #\d+) \((#\d+|[A-Za-z]+)\)/g, (_m, name: string, code: string) =>
      /^#\d+$/.test(code) ? `: ${plainReason(name)} (${code})` : `: ${plainReason(name)}`
    )
    .replace(QUALIFIED_ERROR_RE, (_m, variant: string) => PLAIN_ERROR_REASONS[variant] ?? "a contract rule")
    .replace(/Red-team attack ([a-z0-9_]+)/g, (_m, id: string) => `Simulated attack "${id.replace(/_/g, " ")}"`)
    .replace(/Guardian ML-DSA-65 signature/g, "The guardian's post-quantum signature")
    .replace(/the CAP-85 kill switch/g, "the fleet kill switch")
    .replace(/restored the normal treasury WASM on/g, "restored normal operation on")
    .replace(/reject agent calls with (#\d+)/g, "reject agent payments ($1)");
}

/** Lists the API's signed policy and kill-switch alerts and verifies their HMAC-SHA256 live. */
export function WebhookInspector({ mode = "technical" }: { mode?: UiMode }) {
  const plain = mode === "plain";
  const [events, setEvents] = useState<WebhookEvent[]>([]);
  const [meta, setMeta] = useState<WebhookVerification | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [payload, setPayload] = useState("");
  const [emitBusy, setEmitBusy] = useState(false);
  const [verify, setVerify] = useState<VerifyState>({ status: "idle" });
  const [error, setError] = useState<string | null>(null);

  const selected = events.find((e) => e.id === selectedId) ?? null;

  const select = useCallback((ev: WebhookEvent) => {
    setSelectedId(ev.id);
    setPayload(prettyJson(ev.payloadJson));
    setVerify({ status: "idle" });
  }, []);

  const refresh = useCallback(async () => {
    try {
      const res = await fetch("/api/webhooks/events");
      const body = (await res.json()) as { events?: WebhookEvent[]; verification?: WebhookVerification; error?: string };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setEvents(body.events ?? []);
      setMeta(body.verification ?? null);
      return body.events ?? [];
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not load webhook events");
      return [];
    }
  }, []);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!selectedId && events[0]) select(events[0]);
  }, [events, selectedId, select]);

  const emitTest = async () => {
    setEmitBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/webhooks/test", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const body = (await res.json()) as { event?: WebhookEvent; error?: string };
      if (!res.ok || !body.event) throw new Error(body.error || `HTTP ${res.status}`);
      await refresh();
      select(body.event);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Test alert failed");
    } finally {
      setEmitBusy(false);
    }
  };

  const verifySignature = async () => {
    if (!selected) return;
    setVerify({ status: "busy" });
    setError(null);
    const signedBody = signedBodyFor(payload, selected.payloadJson);
    try {
      const res = await fetch("/api/webhooks/verify", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ payloadJson: signedBody, signatureHeader: selected.signatureHeader }),
      });
      const body = (await res.json()) as { valid?: boolean; reason?: string; error?: string };
      if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
      setVerify({ status: "done", valid: body.valid === true, tampered: signedBody !== selected.payloadJson, reason: body.reason ?? "" });
    } catch (err) {
      setVerify({ status: "idle" });
      setError(err instanceof Error ? err.message : "Verification failed");
    }
  };

  const tamper = () => {
    if (!selected) return;
    // Change one digit in the signed body; the HMAC must no longer match.
    const next = /\d/.test(payload) ? payload.replace(/\d/, (d) => String((Number(d) + 1) % 10)) : `${payload} `;
    setPayload(next);
    setVerify({ status: "idle" });
  };

  return (
    <div className="space-y-3 text-xs" data-testid="webhook-inspector">
      <p className="text-slate-400">
        Blocked spends (<span className="mono-tabular">#13</span>, <span className="mono-tabular">#10</span>), red-team blocks and
        fleet lockdown or restore emit an alert signed with HMAC-SHA256. The signing key never leaves the API; only its
        fingerprint is public.
      </p>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 rounded-lg border border-slate-800 bg-[#090C12] px-3 py-2 text-[11px]">
        <span className="text-slate-400">
          Header <code className="mono-tabular text-slate-200">{meta?.header ?? WEBHOOK_SIGNATURE_HEADER}</code>
        </span>
        <span className="text-slate-400">
          Key <code className="mono-tabular text-slate-200">{meta ? shortHash(meta.keyFingerprint, 14, 6) : "-"}</code>
        </span>
        <span className="text-slate-400">
          Source <span className="text-slate-200">{meta?.keySource === "env" ? "PARSEC_WEBHOOK_SECRET" : "ephemeral per process"}</span>
        </span>
      </div>
      <div className="flex flex-wrap gap-2">
        <button
          type="button"
          disabled={emitBusy}
          onClick={() => void emitTest()}
          className="whitespace-nowrap rounded-md border border-[#F59E0B]/50 bg-[#F59E0B]/10 px-3 py-1.5 font-medium text-[#F59E0B] hover:bg-[#F59E0B]/20 disabled:opacity-50"
        >
          {emitBusy ? "Emitting..." : "Emit Test Policy Alert"}
        </button>
        <button
          type="button"
          disabled={!selected || verify.status === "busy"}
          onClick={() => void verifySignature()}
          className="whitespace-nowrap rounded-md border border-[#10B981]/50 bg-[#10B981]/10 px-3 py-1.5 font-medium text-[#10B981] hover:bg-[#10B981]/20 disabled:opacity-50"
        >
          {verify.status === "busy" ? "Verifying..." : "Verify HMAC Signature"}
        </button>
        <button
          type="button"
          disabled={!selected}
          onClick={tamper}
          className="whitespace-nowrap rounded-md border border-slate-700 bg-[#090C12] px-3 py-1.5 text-slate-300 hover:border-[#EF4444]/60 disabled:opacity-50"
        >
          Tamper 1 Byte
        </button>
        {selected && payload !== prettyJson(selected.payloadJson) && (
          <button
            type="button"
            onClick={() => select(selected)}
            className="whitespace-nowrap rounded-md border border-slate-700 bg-[#090C12] px-3 py-1.5 text-slate-300 hover:border-slate-500"
          >
            Reset Payload
          </button>
        )}
      </div>

      {verify.status === "done" && (
        <div
          data-testid="webhook-verify-result"
          className={`flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
            verify.valid ? "border-[#10B981]/50 bg-[#10B981]/10" : "border-[#EF4444]/50 bg-[#EF4444]/10"
          }`}
        >
          <span className={`font-semibold ${verify.valid ? "text-[#10B981]" : "text-[#EF4444]"}`}>
            {verify.valid ? "VALID HMAC-SHA256" : verify.tampered ? "TAMPERED -> INVALID" : "INVALID"}
          </span>
          <span className="min-w-0 text-[11px] text-slate-300">{verify.reason}</span>
        </div>
      )}

      {events.length === 0 ? (
        <p className="rounded-lg border border-dashed border-slate-700 px-3 py-3 text-slate-400">
          No alerts yet in this API session. Run a red-team preset, simulate 20 XLM, or emit a test alert.
        </p>
      ) : (
        <ul className="space-y-1.5" aria-label="Signed webhook events">
          {events.slice(0, VISIBLE_EVENTS).map((ev) => (
            <li key={ev.id}>
              <button
                type="button"
                onClick={() => select(ev)}
                aria-pressed={ev.id === selectedId}
                className={`w-full min-w-0 rounded-lg border px-3 py-2 text-left ${
                  ev.id === selectedId ? "border-[#F59E0B]/60 bg-[#F59E0B]/5" : "border-slate-800 bg-[#090C12] hover:border-slate-700"
                }`}
              >
                <div className="flex flex-wrap items-center gap-2">
                  <span className={`mono-tabular whitespace-nowrap rounded border px-1.5 py-0.5 text-[10px] font-semibold ${eventTone(ev.eventType)}`}>
                    {ev.eventType}
                  </span>
                  {ev.errorCode !== "NONE" &&
                    (plain ? (
                      <span className="text-[10px] font-medium text-slate-300" data-testid="webhook-error-label" title={`${ev.errorName} (${ev.errorCode})`}>
                        {plainErrorLabel(ev)}
                      </span>
                    ) : (
                      <span className="mono-tabular text-[10px] text-slate-400" data-testid="webhook-error-label">
                        {ev.errorCode}
                      </span>
                    ))}
                  {ev.test && <span className="rounded bg-slate-700/60 px-1.5 py-0.5 text-[10px] text-slate-300">TEST</span>}
                  <span className="mono-tabular ml-auto whitespace-nowrap text-[10px] text-slate-400">
                    {new Date(ev.timestamp).toLocaleTimeString("en-US", { hour12: false })}
                  </span>
                </div>
                <div className="mt-1 break-words text-[11px] text-slate-300">{plain ? plainSummary(ev) : ev.summary}</div>
              </button>
            </li>
          ))}
        </ul>
      )}
      {events.length > VISIBLE_EVENTS && (
        <p className="text-[11px] text-slate-400">
          Showing {VISIBLE_EVENTS} of {events.length}. Full list: <code className="mono-tabular">GET /api/webhooks/events</code>
        </p>
      )}

      {selected && (
        <div className="space-y-1.5">
          <div className="mono-tabular break-all rounded-lg border border-slate-800 bg-[#090C12] px-3 py-2 text-[11px] text-slate-300">
            <span className="text-slate-400">{WEBHOOK_SIGNATURE_HEADER}: </span>
            <span data-testid="webhook-signature">{selected.signatureHeader}</span>
          </div>
          <label className="block text-[11px] text-slate-400">
            Signed payload, pretty-printed (edit it to see verification fail; verified as the exact compact bytes the API signed)
            <textarea
              data-testid="webhook-payload"
              value={payload}
              onChange={(e) => {
                setPayload(e.target.value);
                setVerify({ status: "idle" });
              }}
              spellCheck={false}
              wrap="off"
              rows={14}
              className="mono-tabular mt-1 block min-h-48 w-full resize-y overflow-x-auto whitespace-pre rounded-lg border border-slate-700 bg-[#090C12] p-3 text-[11px] leading-relaxed text-slate-200 focus:border-[#F59E0B] focus:outline-none"
            />
          </label>
        </div>
      )}
      {error && <p className="text-[11px] text-[#EF4444]">{error}</p>}
    </div>
  );
}

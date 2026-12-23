import { useState } from "react";
import { PARSEC_MCP_TOOLS } from "@parsec/sdk/browser";
import { copyText } from "../format.js";
import type { ParsecState } from "../types.js";

interface AgentQuickConnectProps {
  state: ParsecState | null;
}

export function CopyBlock({ label, text, maxHeightClass = "max-h-64" }: { label: string; text: string; maxHeightClass?: string }) {
  const [copied, setCopied] = useState<"ok" | "fail" | null>(null);
  const onCopy = async () => {
    const ok = await copyText(text);
    setCopied(ok ? "ok" : "fail");
    window.setTimeout(() => setCopied(null), 1800);
  };
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-slate-400">{label}</span>
        <button
          type="button"
          onClick={() => void onCopy()}
          className={`whitespace-nowrap rounded-md border px-2.5 py-1 text-[11px] font-medium ${
            copied === "ok"
              ? "border-[#10B981]/60 bg-[#10B981]/15 text-[#10B981]"
              : copied === "fail"
                ? "border-[#EF4444]/60 bg-[#EF4444]/15 text-[#EF4444]"
                : "border-slate-700 bg-[#090C12] text-slate-200 hover:border-[#F59E0B]/60"
          }`}
        >
          {copied === "ok" ? "Copied" : copied === "fail" ? "Copy blocked" : "Copy"}
        </button>
      </div>
      <pre className={`mono-tabular ${maxHeightClass} overflow-auto whitespace-pre-wrap break-all rounded-lg border border-slate-800 bg-[#090C12] p-3 text-[11px] leading-relaxed text-slate-300`}>
        {text}
      </pre>
    </div>
  );
}

const DISCOVERY_LINKS: Array<[string, string]> = [
  ["/llms.txt", "llms.txt"],
  ["/skill.md", "skill.md"],
  ["/.well-known/parsec.json", "parsec.json"],
  ["/api/audit-log.csv", "audit-log.csv"],
];

/** Pill row linking the machine-readable discovery documents served by the API. */
export function AgentDiscoveryLinks({ origin }: { origin: string }) {
  const [copied, setCopied] = useState<string | null>(null);
  const onCopy = async (url: string) => {
    if (await copyText(url)) {
      setCopied(url);
      window.setTimeout(() => setCopied((c) => (c === url ? null : c)), 1500);
    }
  };
  return (
    <div className="space-y-1.5" data-testid="agent-discovery">
      <span className="text-xs text-slate-400">Agent Discovery (1 HTTP call each)</span>
      <div className="flex flex-wrap gap-2">
        {DISCOVERY_LINKS.map(([path, label]) => {
          const url = `${origin}${path}`;
          return (
            <span
              key={path}
              className="inline-flex items-center overflow-hidden rounded-full border border-slate-700 bg-[#090C12] text-[11px]"
            >
              <a
                href={path}
                target="_blank"
                rel="noreferrer"
                className="mono-tabular whitespace-nowrap px-2.5 py-1 text-[#F59E0B] hover:bg-[#F59E0B]/10"
              >
                {label}
              </a>
              <button
                type="button"
                onClick={() => void onCopy(url)}
                aria-label={`Copy ${url}`}
                className="whitespace-nowrap border-l border-slate-700 px-2 py-1 text-slate-400 hover:text-slate-200"
              >
                {copied === url ? "Copied" : "Copy"}
              </button>
            </span>
          );
        })}
      </div>
    </div>
  );
}

/** Copy-paste snippets for plugging Parsec into any MCP client (remote HTTP or local stdio) or the CLI. */
export function AgentQuickConnect({ state }: AgentQuickConnectProps) {
  // Always the origin this page was served from, so copied configs point at the live API (HTTPS on Render).
  const origin = window.location.origin;
  const remoteJson = JSON.stringify({ mcpServers: { parsec: { type: "http", url: `${origin}/mcp` } } }, null, 2);
  const curlTest = `curl -s -X POST ${origin}/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'`;
  const mcpJson = JSON.stringify(
    {
      mcpServers: {
        parsec: {
          command: "node",
          args: ["<parsec-checkout>/packages/mcp/dist/index.js"],
          env: {
            PARSEC_API_URL: origin,
            PARSEC_PRICE_GUARD_ID: state?.contracts.priceGuardId ?? "",
            PARSEC_FLEET_MANAGER_ID: state?.contracts.fleetManagerId ?? "",
            PARSEC_CHANNEL_ID: state?.contracts.channelId ?? "",
          },
        },
      },
    },
    null,
    2
  );
  const cliCommand = `parsec pay ${origin}/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle`;

  return (
    <div className="space-y-3">
      <p className="text-xs text-slate-400">
        All {PARSEC_MCP_TOOLS.length} tools (
        <code className="mono-tabular text-[#F59E0B]">parsec_simulate_spend</code>,{" "}
        <code className="mono-tabular text-[#F59E0B]">parsec_check_price_guard</code>,{" "}
        <code className="mono-tabular text-[#F59E0B]">parsec_stream_mpp_call</code> and more) are available two ways:
        remotely over Streamable HTTP with zero setup, or locally over stdio from{" "}
        <code className="mono-tabular text-slate-200">@parsec/mcp</code>.
      </p>
      <AgentDiscoveryLinks origin={origin} />
      <div className="space-y-3 rounded-lg border border-[#10B981]/30 bg-[#10B981]/5 p-3" data-testid="remote-mcp">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="text-xs font-semibold text-[#10B981]">Live Remote HTTP MCP</span>
          <code className="mono-tabular break-all text-[11px] text-slate-200">POST {origin}/mcp</code>
        </div>
        <CopyBlock label="1-line test (JSON-RPC tools/list)" text={curlTest} maxHeightClass="max-h-28" />
        <CopyBlock label="Generic HTTP MCP client config" text={remoteJson} maxHeightClass="max-h-40" />
      </div>
      <details className="rounded-lg border border-slate-800 p-3">
        <summary className="cursor-pointer text-xs font-semibold text-slate-200">Run it locally: stdio MCP and CLI</summary>
        <div className="mt-3 space-y-3">
          <CopyBlock label="mcp.json (@parsec/mcp, after pnpm build)" text={mcpJson} />
          <CopyBlock label="CLI: HTTP 402 -> voucher stream -> on-chain settle" text={cliCommand} />
        </div>
      </details>
    </div>
  );
}

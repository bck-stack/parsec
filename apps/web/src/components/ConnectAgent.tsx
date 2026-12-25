import { Keypair } from "@stellar/stellar-sdk";
import { useEffect, useState } from "react";
import type { UiMode } from "../copy.js";
import { type FoundKey, readFoundKey } from "../openKey.js";
import { type OwnVault, connectOwnAgent, setLeakReward, useOwnVault } from "../ownVault.js";
import { CopyBlock } from "./AgentQuickConnect.js";

type Way = "mcp" | "code";

const REWARD_XLM = "1";

/** What a finder of the agent's key gets, and the end of a key that was handed in. */
function LeakReward({ vault, secret }: { vault: OwnVault; secret: string }) {
  const { busy } = useOwnVault();
  const [key, setKey] = useState<FoundKey | null>(null);
  const agent = Keypair.fromSecret(secret).publicKey();
  useEffect(() => {
    if (busy) return;
    let gone = false;
    readFoundKey(vault.contractId, agent)
      .then((k) => !gone && setKey(k))
      .catch(() => undefined); // The setting still works; only its state is missing.
    return () => void (gone = true);
  }, [vault.contractId, agent, busy]);

  if (key?.revoked) {
    return (
      <div className="rounded-xl border border-[#EF4444]/50 bg-[#EF4444]/5 p-3 text-sm text-slate-300" data-testid="key-handed-in">
        <p>Somebody handed this key in. It can never pay again. Your other agents go on.</p>
        <button type="button" disabled={busy !== null} onClick={() => void connectOwnAgent()} className="mt-2 rounded-lg border border-[#F59E0B] px-3 py-2 font-semibold text-[#F59E0B] disabled:opacity-50">
          {busy === "connect_agent" ? "Signing..." : "Make a new key"}
        </button>
      </div>
    );
  }
  const reward = key?.setAsideXlm ?? 0;
  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 p-3">
      <p className="min-w-0 flex-1 basis-56 text-sm text-slate-300" data-testid="leak-reward">
        {reward > 0 ? (
          <>
            Whoever finds this key gets {reward} XLM for{" "}
            <a className="text-[#F59E0B] underline" href="/?view=found" target="_blank" rel="noreferrer">
              handing it in
            </a>
            , less if they spend with it first. The key is dead from then on.
          </>
        ) : (
          `If this key ever leaks, make it pay to say so: ${REWARD_XLM} XLM of your savings for whoever hands it in.`
        )}
      </p>
      <button type="button" disabled={busy !== null || !key} onClick={() => void setLeakReward(reward > 0 ? "0" : REWARD_XLM)} data-testid="set-leak-reward" className="rounded-lg border border-slate-700 px-3 py-2 text-sm font-medium text-slate-200 hover:border-slate-500 disabled:opacity-50">
        {busy === "leak_reward" ? "Signing..." : reward > 0 ? "Take it back" : `Set ${REWARD_XLM} XLM aside`}
      </button>
    </div>
  );
}

/** A key for an agent the visitor runs somewhere else, and the lines that agent needs. */
export function ConnectAgent({ vault, mode }: { vault: OwnVault; mode: UiMode }) {
  const plain = mode === "plain";
  const { busy, params } = useOwnVault();
  const [way, setWay] = useState<Way>("mcp");
  const { origin } = window.location;
  const secret = vault.ownAgentSecret;

  if (!secret) {
    return (
      <div className="space-y-2 border-t border-slate-800 pt-4">
        <h4 className="text-sm font-semibold text-[#F4F1EA]">Let your own agent use this wallet</h4>
        <p className="text-xs text-slate-400">
          {plain
            ? "It gets a key of its own with the same limits. It can buy things on the web by itself, and it stops when you stop your agents."
            : "Makes an Ed25519 key and signs pq_set_agent_policy for it (key_signs = true), so stock x402 clients can sign for this vault."}
        </p>
        <button
          type="button"
          disabled={busy !== null}
          onClick={() => void connectOwnAgent()}
          className="rounded-lg border border-[#F59E0B] px-3 py-2 text-sm font-semibold text-[#F59E0B] hover:bg-[#F59E0B]/10 disabled:opacity-50"
          data-testid="connect-agent"
        >
          {busy === "connect_agent" ? "Signing..." : "Connect my agent"}
        </button>
      </div>
    );
  }

  // With hidden limits the agent needs them to prove that a payment is allowed.
  const { hidden, payees, perTxUsd, dailyUsd } = vault;
  const hiddenLimits = hidden && JSON.stringify({ payees, perTxUsd, dailyUsd, saltHex: hidden.saltHex });
  const mcp = JSON.stringify(
    { mcpServers: { parsec: { command: "npx", args: ["-y", `${origin}/parsec-mcp.tgz`], env: { PARSEC_API_URL: origin, PARSEC_VAULT_ID: vault.contractId, PARSEC_AGENT_SECRET: secret, ...(hiddenLimits ? { PARSEC_HIDDEN_LIMITS: hiddenLimits } : {}) } } } },
    null,
    2
  );
  const task = `Buy ${origin}/api/x402/payee-report with the JSON body {"address":"${vault.payees[0] ?? vault.agent}"} and tell me whether that payee looks safe.`;
  const code = `// npm install @x402/fetch @x402/stellar
import { wrapFetchWithPayment, x402Client } from "@x402/fetch";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";

const key = createEd25519Signer("${secret}", "stellar:testnet");
const vault = { ...key, address: "${vault.contractId}" };
// x402 pays USDC by default; this also allows Testnet XLM.
const client = new x402Client()
  .register("stellar:*", new ExactStellarScheme(vault))
  .setSpendControls({ allowedAssets: [{ network: "stellar:testnet", asset: "${params?.xlmSacId}" }] });
const pay = wrapFetchWithPayment(fetch, client);

const res = await pay("${origin}/api/x402/payee-report", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ address: "${vault.payees[0] ?? vault.agent}" }),
});
console.log(res.status, await res.json());`;

  return (
    <div className="space-y-3 border-t border-slate-800 pt-4" data-testid="connected-agent">
      <h4 className="text-sm font-semibold text-[#F4F1EA]">Your agent is connected</h4>
      <div role="radiogroup" aria-label="How your agent connects" className="flex flex-wrap gap-2">
        {(
          [
            ["mcp", "Any MCP client"],
            ["code", "Your own code"],
          ] as const
        ).map(([id, label]) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={way === id}
            onClick={() => setWay(id)}
            className={`rounded-full px-3 py-1.5 text-sm font-medium ${way === id ? "bg-slate-200 text-[#090C12]" : "border border-slate-700 text-slate-300"}`}
          >
            {label}
          </button>
        ))}
      </div>
      {way === "mcp" ? (
        <>
          <CopyBlock label="Paste into the MCP settings of your agent" text={mcp} />
          <CopyBlock label="Then ask it to buy something, for example this 0.05 XLM report" text={task} />
        </>
      ) : (
        <CopyBlock label="Standard x402 packages from npm, nothing of Parsec in between" text={code} />
      )}
      {hidden && (
        <p className="text-xs text-slate-300" data-testid="connect-hidden">
          Your limits are hidden, so {way === "mcp" ? "the settings hold them for the agent, which proves each payment is within them. Copy the settings again after you change a limit or a payee." : "a payment goes through only after a proof for that payee. The MCP server makes it by itself; in your own code, call showHiddenLimits of the SDK first."}
        </p>
      )}
      <LeakReward vault={vault} secret={secret} />
      <p className="text-xs text-slate-400">The key above is a Testnet key and can spend only within your limits. "Stop all my agents" stops it too.</p>
    </div>
  );
}

export type UiMode = "plain" | "technical";
export type MissionTab = "stream" | "redteam" | "qday" | "muxed";

export const MODE_STORAGE_KEY = "parsec.mode";

export function isUiMode(v: unknown): v is UiMode {
  return v === "plain" || v === "technical";
}

/** URL `?mode=` wins, then localStorage, then Plain for first-time visitors. */
export function initialMode(): UiMode {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get("mode");
    if (isUiMode(fromUrl)) return fromUrl;
    const stored = window.localStorage.getItem(MODE_STORAGE_KEY);
    if (isUiMode(stored)) return stored;
  } catch {
    // Storage can be blocked (private mode); fall back to the default.
  }
  return "plain";
}

interface ModeCopy {
  heroTitle: string;
  heroSubtitle: string;
  lifecycle: string;
  tabs: Record<MissionTab, [string, string]>;
  panels: {
    stream: string;
    meter: string;
    studio: string;
    calculator: string;
    simulator: string;
    redteam: string;
    verdict: string;
    connect: string;
    webhooks: string;
    builder: string;
    freeze: string;
    pqCost: string;
    bench: string;
    deposit: string;
    recovery: string;
    statsTitle: string;
    statsSubtitle: string;
  };
}

export const COPY: Record<UiMode, ModeCopy> = {
  plain: {
    heroTitle: "Cap what your AI agents spend.",
    heroSubtitle:
      "Set hard dollar caps, split incoming funds automatically across cold, ops, and agent buckets, and freeze every wallet in 5 seconds if a key leaks.",
    lifecycle: "How Parsec protects your agents' money",
    tabs: {
      stream: ["1. Fund & Pay", "Auto-split deposits, pay per token"],
      redteam: ["2. Limits & Safety", "Risk calculator, caps, blocked attacks"],
      qday: ["3. Emergency Freeze", "Freeze every wallet in one step"],
      muxed: ["4. Withdraw Anytime", "Offline file, no server needed"],
    },
    panels: {
      stream: "Deterministic Metered Token Stream (HTTP 402 Pay-Per-Token Demo)",
      meter: "Live payment meter",
      studio: "Unique Deposit Addresses (No Memos)",
      calculator: "How much could a leaked agent key cost you?",
      simulator: "Try a spend against the live limits",
      redteam: "Attack the wallet (live simulation, nothing sent)",
      verdict: "What the contract decided",
      connect: "Connect an AI Agent (MCP / CLI)",
      webhooks: "Signed alerts when something is blocked",
      builder: "Build your own spending policy",
      freeze: "Freeze every agent wallet in one step",
      pqCost: "Cost of quantum-safe signatures",
      bench: "Quantum-safe key sizes and storage savings",
      deposit: "Live deposit into a sub-account",
      recovery: "Withdraw without this website (offline file)",
      statsTitle: "Live Stats: a guard that keeps checking itself",
      statsSubtitle:
        "Every number below is read live from Stellar Testnet. Each heartbeat run re-checks prices, limits and the freeze switch and seals the result with a SHA-256 fingerprint. Nothing is sent, so 0 XLM is spent.",
    },
  },
  technical: {
    heroTitle: "Post-Quantum AI Agent Fleet Custody on Stellar Protocol 30.",
    heroSubtitle:
      "CAP-87 ML-DSA-44/65/87 guardian auth, CAP-84 W... sub-account waterfall, CAP-71 delegated policies, SEP-40 Reflector guard, and 1-block CAP-85 ExternalRef fleet lockdown.",
    lifecycle: "AI Agent Treasury Guard lifecycle",
    tabs: {
      stream: ["1. Fund & Pay", "CAP-84 W... 70/20/10 + HTTP 402 MPP"],
      redteam: ["2. Enforce Limits", "Exposure Calc + Simulator + Red-Team"],
      qday: ["3. Emergency Freeze", "CAP-87 ML-DSA-65 + CAP-85 1-Block Lockdown"],
      muxed: ["4. Sovereign Exit", "W... Studio + 0-CDN Recovery + Parity"],
    },
    panels: {
      stream: "Deterministic Metered Token Stream (HTTP 402 Pay-Per-Token Demo)",
      meter: "Live off-chain voucher telemetry",
      studio: "CAP-84 W... Sub-Account Studio (derive, QR, decode)",
      calculator: "Fleet Exposure & Rent Savings Calculator (per-tx cap, CAP-85, CAP-87)",
      simulator: "Live Policy Simulator (Vault Alpha agent_spend)",
      redteam: "Red-Team presets (live Soroban simulation)",
      verdict: "Red-Team contract verdict",
      connect: "Connect an AI Agent (MCP / CLI)",
      webhooks: "Signed Webhook & Alert Inspector",
      builder: "Build Your Own Agent Policy (fresh ML-DSA guardian key)",
      freeze: "CAP-87 ML-DSA-65 + CAP-85 ExternalRef single-ledger fleet freeze",
      pqCost: "Post-quantum verification cost",
      bench: "ML-DSA-44 / 65 / 87 Browser Benchmark & Storage Rent Savings",
      deposit: "CAP-84 W... muxed address studio",
      recovery: "Zero-server offline recovery (parsec-recovery.html)",
      statsTitle: "Live /api/stats Telemetry & Guard Heartbeat Log",
      statsSubtitle:
        "Protocol 30 ledger, SEP-40 Reflector quotes, MPP channel cursor, blocked calls and 21-entry TTL status. Heartbeat runs fingerprint sha256(canonicalJson) of prices, policy, simulations and fleet mode; the payload SHA-256 is recomputed in this browser with crypto.subtle.",
    },
  },
};

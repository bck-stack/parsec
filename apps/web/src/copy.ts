export type UiMode = "plain" | "technical";
/** Mission Control tabs, in display order: firewall first, then fleet freeze, self-service, proofs. */
export type MissionTab = "redteam" | "qday" | "deploy" | "stream";
export const MISSION_TABS: readonly MissionTab[] = ["redteam", "qday", "deploy", "stream"];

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
  /** Three limits of the wallet on the first screen: [value, what it limits]. */
  heroLimits: ReadonlyArray<readonly [string, string]>;
  lifecycle: string;
  tabs: Record<MissionTab, [string, string]>;
  panels: {
    stream: string;
    meter: string;
    studio: string;
    x402: string;
    deploy: string;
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
    heroTitle: "Cap what your AI agents spend. Stop them all at once.",
    heroSubtitle:
      "Each agent here pays from its own wallet on Stellar. The wallet refuses whatever breaks your limits, and one quantum-safe signature freezes every wallet you run in the same moment.",
    heroLimits: [
      ["$1", "at most per payment"],
      ["$5", "at most per day"],
      ["0", "to anyone you did not approve"],
    ],
    lifecycle: "How Parsec protects your agents' money",
    tabs: {
      redteam: ["1. Agent Spend Firewall", "Live caps + x402 attack arena"],
      qday: ["2. 25-Wallet Freeze", "One quantum-safe switch, 1 ledger"],
      deploy: ["3. Deploy Your Own Vault", "Your key, your caps, live Testnet"],
      stream: ["4. Proofs, 402 & Recovery", "Pay per token, withdraw offline"],
    },
    panels: {
      stream: "Metered Token Stream (HTTP 402 Pay-Per-Token)",
      meter: "Live payment meter",
      studio: "Unique Deposit Addresses (No Memos)",
      x402: "x402 Attack Arena: a paid API asks your agent for money",
      deploy: "Deploy Your Own Vault (self-service, live Testnet)",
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
    heroTitle: "Cap what your AI agents spend, enforced by __check_auth.",
    heroSubtitle:
      "CAP-71 delegated USD caps priced by a Reflector + RedStone quorum of 2, CAP-87 ML-DSA-65 guardians (36-byte commitments), CAP-84 70/20/10 bucket firewall, and a CAP-85 ExternalRef lockdown of 25 vaults in 1 ledger.",
    heroLimits: [
      ["$1.00", "PerTxCapExceeded #13"],
      ["$5.00", "DailyCapExceeded #14"],
      ["Allowlist", "RecipientNotAllowlisted #10"],
    ],
    lifecycle: "AI Agent Treasury Guard lifecycle",
    tabs: {
      redteam: ["1. AI Agent Spend Firewall", "CAP-71 caps + x402 Attack Arena"],
      qday: ["2. 25-Vault PQ Lockdown", "ML-DSA-65 + CAP-85, O(1), 1 ledger"],
      deploy: ["3. Deploy Your Own Vault", "Browser ML-DSA-65 + USD caps"],
      stream: ["4. Proof Ledger + HTTP 402", "MPP channel + 0-CDN recovery"],
    },
    panels: {
      stream: "Metered Token Stream (HTTP 402 Pay-Per-Token)",
      meter: "Live off-chain voucher telemetry",
      studio: "CAP-84 W... Sub-Account Studio (derive, QR, decode)",
      x402: "x402 Attack Arena (@x402/stellar exact, live Testnet)",
      deploy: "Deploy Your Own Vault (POST /api/vaults/deploy-custom)",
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

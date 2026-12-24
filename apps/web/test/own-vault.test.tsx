import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair } from "@stellar/stellar-sdk";
import { type VaultAction, buildVaultAction, hexToBytes, loadPqSigning } from "@parsec/sdk/browser";
import { LiveAgent } from "../src/components/LiveAgent.js";
import { forgetVault, limitsProblem } from "../src/ownVault.js";

const NETWORK = "Test SDF Network ; September 2015";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const SPONSOR = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";
const SUPPLIER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const limits = { maxPerTxUsd: 100, maxDailyUsd: 1000, maxAllowlist: 5, perIpPerHour: 3, globalPerDay: 40 };
const agentInfo = { enabled: true, vaultId: null, supplier: SUPPLIER, agentPublicKey: SPONSOR, strangerExample: null, maxMessageChars: 400, systemPrompt: "p" };
const BUCKETS = { cold_pq: "140000000", tax_reserve: "40000000", agent_hot: "20000000", total_tracked: "200000000" };

type Body = Record<string, any>;

/** An API with one vault behind it, which keeps the nonce like the contract does. */
function api() {
  const sent: Record<string, Body[]> = { deploy: [], actions: [], run: [] };
  let nonce = 2;
  let conflict = false;
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Body) : {};
      if (url === "/api/agent") return json(agentInfo);
      if (url === "/api/agent/run") {
        sent.run!.push(body);
        const blocked = { status: "blocked", contractError: { code: 6, name: "VaultLockedDown", qualifiedName: "TreasuryError::VaultLockedDown" }, txHash: "cd".repeat(32), explorerUrl: "https://stellar.expert/cd" };
        return json({ model: "m", message: "m", reply: "refused", vaultId: body.vaultId, steps: [{ to: SUPPLIER, toLabel: "supplier", amountXlm: "1", reason: "", outcome: blocked }], buckets: { before: BUCKETS, after: BUCKETS } });
      }
      if (url === "/api/vaults/deploy-custom" && !init) return json({ deployer: SPONSOR, networkPassphrase: NETWORK, xlmSacId: XLM_SAC, limits, enabled: true });
      if (url === "/api/vaults/deploy-custom") {
        sent.deploy!.push(body);
        return json({ contractId: body.contractId, txs: [{ label: "createContract", txHash: "aa".repeat(32), explorerUrl: "https://stellar.expert/aa" }] }, 201);
      }
      if (url.endsWith("/actions")) {
        sent.actions!.push(body);
        if (conflict) {
          conflict = false;
          nonce = 7;
        }
        if (body.nonce !== String(nonce)) return json({ error: "moved on", nonce: String(nonce) }, 409);
        nonce += 1;
        return json({ txHash: "bb".repeat(32), explorerUrl: "https://stellar.expert/bb", nextNonce: String(nonce) });
      }
      return json({ pqNonce: String(nonce), frozen: null, buckets: BUCKETS, policy: null });
    })
  );
  return { sent, moveOn: () => void (conflict = true) };
}

async function create() {
  render(<LiveAgent mode="plain" />);
  fireEvent.click(await screen.findByTestId("own-vault-create"));
  await screen.findByTestId("own-vault", {}, { timeout: 4000 });
}

/** The order's signature must cover exactly what was sent, for the vault that was created. */
async function verifies(deploy: Body, order: Body, action: VaultAction) {
  const { verifyPqAction } = await loadPqSigning();
  const { message } = buildVaultAction({ networkPassphrase: NETWORK, contractId: deploy.contractId, nonce: BigInt(order.nonce), action });
  return verifyPqAction(hexToBytes(order.signatureHex), hexToBytes(order.guardianPublicKeyHex), "ml-dsa-65", message);
}

beforeEach(() => {
  sessionStorage.clear();
  // jsdom brings its own Uint8Array, which Node's Buffer is not an instance of. Browsers have only one.
  vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer));
});
afterEach(() => {
  cleanup();
  forgetVault();
  vi.unstubAllGlobals();
});

describe("the visitor's own vault", () => {
  it("is created for the live agent with small limits, and the agent then pays from it", async () => {
    const { sent } = api();
    await create();
    const deploy = sent.deploy![0]!;
    expect(deploy).toMatchObject({ perTxUsd: 0.05, dailyUsd: 0.1, agent: SPONSOR, allowlist: [SUPPLIER] });
    expect(JSON.stringify(deploy)).not.toContain(JSON.parse(sessionStorage.getItem("parsec-own-vault")!).guardianSeedHex);
    fireEvent.click(screen.getByText("Pay 1 XLM"));
    expect((await screen.findByTestId("agent-result")).textContent).toContain("you froze it (#6)");
    expect(screen.getByTestId("refused-tx").getAttribute("href")).toBe("https://stellar.expert/cd");
    expect(sent.run![0]!.vaultId).toBe(deploy.contractId);
    fireEvent.click(screen.getByText("the demo wallet"));
    expect(screen.getByText("Overpay 20 XLM")).toBeTruthy();
  });

  it("signs a freeze, and signs again when the vault has moved on to another nonce", async () => {
    const { sent, moveOn } = api();
    await create();
    moveOn();
    fireEvent.click(screen.getByTestId("own-freeze"));
    await waitFor(() => expect(screen.getByTestId("own-vault-state").textContent).toBe("FROZEN"));
    expect(sent.actions!.map((a) => a.nonce)).toEqual(["2", "7"]);
    expect(await verifies(sent.deploy![0]!, sent.actions![1]!, { type: "freeze" })).toBe(true);
    expect(await verifies(sent.deploy![0]!, sent.actions![1]!, { type: "unfreeze" })).toBe(false);
  });

  it("signs new limits and the withdrawal of the whole savings", async () => {
    const { sent } = api();
    await create();
    fireEvent.change(screen.getByTestId("own-limit-tx"), { target: { value: "0.5" } });
    fireEvent.change(screen.getByTestId("own-limit-day"), { target: { value: "0.2" } });
    fireEvent.click(screen.getByText("Sign new limits"));
    expect(await screen.findByText(/between the limit for one payment and \$1000/)).toBeTruthy();
    fireEvent.change(screen.getByTestId("own-limit-day"), { target: { value: "1" } });
    fireEvent.click(screen.getByText("Sign new limits"));
    await waitFor(() => expect(sent.actions).toHaveLength(1));
    expect(sent.actions![0]!.action).toMatchObject({ type: "set_limits", perTxUsd: 0.5, dailyUsd: 1, allowlist: [SUPPLIER] });
    fireEvent.click(screen.getByText(/Send it back to the one that paid it in/));
    await waitFor(() => expect((screen.getByText("Sign and send") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByText("Sign and send"));
    await waitFor(() => expect(sent.actions).toHaveLength(2));
    expect(sent.actions![1]!.action).toEqual({ type: "withdraw", to: SPONSOR, bucket: "ColdPq", amountStroops: "140000000" });
    expect(await verifies(sent.deploy![0]!, sent.actions![1]!, { type: "withdraw", to: SPONSOR, tokenId: XLM_SAC, bucket: "ColdPq", amountStroops: 140_000_000n })).toBe(true);
  });

  it("connects an agent of the visitor with its own key, and new limits then hold for both agents", async () => {
    const { sent } = api();
    await create();
    fireEvent.click(screen.getByTestId("connect-agent"));
    const card = await screen.findByTestId("connected-agent");
    const saved = JSON.parse(sessionStorage.getItem("parsec-own-vault")!) as { contractId: string; ownAgentSecret: string };
    const own = Keypair.fromSecret(saved.ownAgentSecret).publicKey();
    expect(sent.actions![0]!.action).toMatchObject({ type: "set_limits", perTxUsd: 0.05, dailyUsd: 0.1, agent: own, allowlist: [SUPPLIER] });
    expect(JSON.stringify(sent.actions)).not.toContain(saved.ownAgentSecret);
    expect(card.textContent).toContain(`"PARSEC_VAULT_ID": "${saved.contractId}"`);
    expect(card.textContent).toContain("/parsec-mcp.tgz");
    fireEvent.click(screen.getByText("Your own code"));
    expect(card.textContent).toContain(`address: "${saved.contractId}"`);
    expect(card.textContent).toMatch(/allowedAssets: \[\{ network: "stellar:testnet", asset: "C[A-Z2-7]{55}" \}\]/);
    fireEvent.change(screen.getByTestId("own-limit-day"), { target: { value: "1" } });
    fireEvent.click(screen.getByText("Sign new limits"));
    await waitFor(() => expect(sent.actions).toHaveLength(3));
    expect(sent.actions!.slice(1).map((a) => a.action.agent)).toEqual([SPONSOR, own]);
  });

  it("refuses limits outside the API's range before anything is signed", () => {
    expect(limitsProblem({ perTxUsd: 0, dailyUsd: 1 }, limits)).toMatch(/one payment/);
    expect(limitsProblem({ perTxUsd: 2, dailyUsd: 1 }, limits)).toMatch(/24-hour/);
    expect(limitsProblem({ perTxUsd: NaN, dailyUsd: 1 }, limits)).toMatch(/one payment/);
    expect(limitsProblem({ perTxUsd: 1, dailyUsd: 5 }, limits)).toBeNull();
  });
});

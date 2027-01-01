import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Account, Keypair, MuxedAccount } from "@stellar/stellar-sdk";
import { SPLIT_PRESETS, type VaultAction, type VaultActionCall, buildLeakReportMessage, buildOpeningOrders, buildSwitchAction, buildVaultAction, hexToBytes, hiddenLimitsRoot, loadPqSigning } from "@parsec/sdk/browser";
import { FoundKeyPage } from "../src/components/FoundKey.js";
import { OwnAgents, exposureUsd } from "../src/components/OwnAgents.js";
import { OwnVaultCard } from "../src/components/OwnVaultCard.js";
import { StopPage } from "../src/components/StopCard.js";
import { cardHash, openedCard, stopUrl } from "../src/stopCard.js";
import { forgetTeam } from "../src/team.js";
import { keyFileOf, restoreKey } from "../src/keyFile.js";
import { type Owner, forgetOwner, limitsProblem, lookAtAutoStop, toStroops } from "../src/ownVault.js";

const NETWORK = "Test SDF Network ; September 2015";
const XLM_SAC = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USDC_SAC = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const SPONSOR = "GDVEU3DD4KOFECV66VIHWEZOYX4ZKR3WV27L464SIIPOU2IUI3JCZA57";
const STOP_CARD = "CA7I574TQPR2F5KPAVA4ZGMPPEXMGYHDUDY2HZIW2CS4DMFGLYY7OJHT";
const HIDDEN = "CBQHNAXSI55GX2GN6D67GK7BHVPSLJUGZQEU7WJ5LKR5PNUCGLIMAO4K";
const SUPPLIER = "GBRPYHIL2CI3FNQ4BXLFMNDLFJUNPU2HY3ZMFSHONUCEOASW7QC7OX2H";
const limits = { maxPerTxUsd: 100, maxDailyUsd: 1000, maxAllowlist: 5, perIpPerHour: 3, globalPerDay: 40 };
const agentInfo = { enabled: true, vaultId: null, supplier: SUPPLIER, agentPublicKey: SPONSOR, strangerExample: null, outsideSeller: { name: "SorobanScan", payTo: "GCH5WHIRNCHA2J23YDM2O2SYDBCAHUJ6YKTLM74FEI7DV4IOJR4N5WEN" }, maxMessageChars: 400, systemPrompt: "p" };
const BUCKETS = { cold_pq: "140000000", tax_reserve: "40000000", agent_hot: "20000000", total_tracked: "200000000" };

type Body = Record<string, any>;

/** An API with the visitor's contracts behind it, which keep their nonces like the real ones do. */
function api(refusal = { code: 13, name: "PerTxCapExceeded", qualifiedName: "TreasuryError::PerTxCapExceeded" }) {
  /** `requests` are openings as sent, `deploy` has one entry per wallet in them. */
  const sent: Record<"requests" | "deploy" | "actions" | "switch" | "deposits" | "run" | "reports" | "shown" | "autoStop", Body[]> = { requests: [], deploy: [], actions: [], switch: [], deposits: [], run: [], reports: [], shown: [], autoStop: [] };
  let hiddenRootHex: string | null = null;
  const nonces = new Map<string, number>();
  const frozen = new Set<string>();
  /** The card of the switch, and the cap that the wallets share. */
  let card: { hashHex: string; stoppedAt: number | null } | null = null;
  let sharedCap: { capUsd: number; spentUsd: number } | null = null;
  /** What the server knows of a card that was left with it. */
  let watch: { vaultIds: string[]; refused: number } | null = null;
  const stopTx = { txHash: "5c".repeat(32), explorerUrl: "https://stellar.expert/5c" };
  /** Holds back what the ledger says about a wallet. */
  let ledger: Promise<void> | null = null;
  let conflict = false;
  let rewardXlm = 0;
  let pkHashHex = "";
  const holdLedger = () => {
    let answer!: () => void;
    ledger = new Promise((done) => (answer = done));
    return answer;
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  let txs = 0;
  const tx = () => ({ txHash: (++txs).toString(16).padStart(64, "0"), explorerUrl: "https://stellar.expert/x" });
  const take = (id: string, body: Body) => {
    if (conflict) {
      conflict = false;
      nonces.set(id, 7);
    }
    const at = nonces.get(id)!;
    if (body.nonce !== String(at)) return json({ error: "moved on", nonce: String(at) }, 409);
    nonces.set(id, at + 1);
    return json({ ...tx(), nextNonce: String(at + 1) });
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? (JSON.parse(String(init.body)) as Body) : {};
      const id = /C[A-Z2-7]{55}/.exec(url)?.[0] ?? "";
      if (url === "/api/agent") return json(agentInfo);
      if (url === "/api/agent/run") {
        sent.run.push(body);
        if (watch) watch.refused += 1;
        const blocked = { status: "blocked", contractError: refusal, txHash: "cd".repeat(32), explorerUrl: "https://stellar.expert/cd" };
        return json({ model: "m", message: "m", reply: "refused", vaultId: body.vaultId, steps: [{ to: SUPPLIER, toLabel: "supplier", amountXlm: "1", reason: "", outcome: blocked }], buckets: { before: BUCKETS, after: BUCKETS } });
      }
      if (url === "/api/vaults/deploy-custom" && !init) return json({ deployer: SPONSOR, networkPassphrase: NETWORK, xlmSacId: XLM_SAC, usdcSacId: USDC_SAC, stopCardId: STOP_CARD, hiddenLimitsId: HIDDEN, xlmUsd: 0.2, limits, enabled: true });
      if (url === "/api/vaults/deploy-custom") {
        sent.requests.push(body);
        for (const w of body.wallets) {
          sent.deploy.push({ ...body, ...w });
          nonces.set(w.contractId, w.signatures.length);
        }
        if (body.killSwitch.saltHex) {
          nonces.set(body.killSwitch.contractId, 0);
          card = { hashHex: body.killSwitch.cardHashHex, stoppedAt: null };
        }
        if (body.sharedCap) nonces.set(body.killSwitch.contractId, Number(body.sharedCap.nonce) + 1);
        const { pqKeyCommitment } = await loadPqSigning();
        pkHashHex = pqKeyCommitment("ml-dsa-65", hexToBytes(body.guardianPublicKeyHex)).pkHashHex;
        return json({ ...tx(), wallets: body.wallets.map((w: Body) => ({ contractId: w.contractId, nextNonce: String(w.signatures.length) })) }, 201);
      }
      if (url === "/api/hidden-limits") {
        sent.shown.push(body);
        return json(tx(), 201);
      }
      if (url.startsWith("/api/switches/")) {
        sent.switch.push(body);
        const res = take(id, body);
        const { type } = body.action;
        if (res.ok && type === "freeze_all") frozen.add(id);
        if (res.ok && type === "resume_all") frozen.delete(id);
        if (res.ok && type === "set_shared_cap") sharedCap = body.action.capUsd === null ? null : { capUsd: body.action.capUsd, spentUsd: 0.25 };
        const made = body.action.newCardHashHex ?? body.action.cardHashHex;
        if (res.ok && made) card = { hashHex: made, stoppedAt: null };
        return res;
      }
      if (url.startsWith("/api/leaked-keys")) {
        if (!init) return json({ known: true, revoked: Boolean(sent.reports.length), rewardXlm, setAsideXlm: rewardXlm });
        sent.reports.push(body);
        return json({ ...tx(), rewardXlm });
      }
      if (url.startsWith("/api/auto-stop")) {
        if (init?.method === "POST") {
          sent.autoStop.push(body);
          if (card?.stoppedAt) return json({ error: "This stop card was already used" }, 409);
          watch = { vaultIds: body.vaultIds, refused: 0 };
        }
        if (init?.method === "DELETE") {
          sent.autoStop.push({ end: id, ...body });
          watch = null;
        }
        if (watch && watch.refused >= 3) card = { ...card!, stoppedAt: 77 };
        const triggered = card?.stoppedAt && watch ? { ...stopTx, refusalCount: watch.refused } : null;
        return json({ active: Boolean(watch) && !triggered, vaultIds: watch?.vaultIds, threshold: 3, recentRefusals: watch?.refused ?? 0, triggered }, init?.method === "POST" ? 201 : 200);
      }
      if (url.startsWith("/api/stop-cards/")) {
        if (init) card = { ...card!, stoppedAt: 77 };
        return json(init ? { ...tx(), already: false } : { stopCardId: STOP_CARD, card });
      }
      if (url.endsWith("/deposits")) {
        sent.deposits.push(body);
        return json(body.type === "collect" ? { deposits: [{ asset: "USDC", amountStroops: "30000000", ...tx() }] } : tx());
      }
      if (url.endsWith("/actions")) {
        sent.actions.push(body);
        const res = take(id, body);
        if (res.ok && body.action.type === "leak_reward") rewardXlm = Number(body.action.amountStroops) / 1e7;
        if (res.ok && body.action.type === "set_hidden_limits") hiddenRootHex = body.action.rootHex;
        if (res.ok && body.action.type === "set_limits") hiddenRootHex = null;
        return res;
      }
      await ledger;
      const killSwitch = sent.deploy[0]?.killSwitch.contractId as string;
      return json({
        guardianPkHashHex: pkHashHex,
        pqNonce: String(nonces.get(id)),
        frozen: null,
        buckets: BUCKETS,
        usdcBuckets: BUCKETS,
        split: SPLIT_PRESETS.conservative,
        policy: hiddenRootHex ? { perTxUsd: 0, dailyUsd: 0, allowlist: [], hiddenRootHex, spentUsd: 0 } : { perTxUsd: 0.05, dailyUsd: 0.1, allowlist: [SUPPLIER] },
        killSwitch: { contractId: killSwitch, nonce: String(nonces.get(killSwitch)), frozen: frozen.has(killSwitch) || Boolean(card?.stoppedAt), stoppedByCard: Boolean(card?.stoppedAt), sharedCap },
      });
    })
  );
  return { sent, moveOn: () => void (conflict = true), useCard: () => void (card = { ...card!, stoppedAt: 77 }), card: () => card, restart: () => void (watch = null), holdLedger };
}

const owner = () => JSON.parse(localStorage.getItem("parsec-owner")!);
const idle = () => waitFor(() => expect((screen.getByTestId("stop-all") as HTMLButtonElement).disabled).toBe(false));

async function create() {
  render(<OwnAgents mode="plain" />);
  fireEvent.click(await screen.findByTestId("own-vault-create"));
  await screen.findByTestId("own-vault", {}, { timeout: 4000 });
  await idle();
}

async function verifies(deploy: Body, order: Body, call: VaultActionCall) {
  const { verifyPqAction } = await loadPqSigning();
  return verifyPqAction(hexToBytes(order.signatureHex), hexToBytes(deploy.guardianPublicKeyHex), "ml-dsa-65", call.message);
}
/** The order's signature must cover exactly what was sent, for the wallet that was opened. */
const walletOrder = (deploy: Body, order: Body, action: VaultAction) =>
  verifies(deploy, order, buildVaultAction({ networkPassphrase: NETWORK, contractId: deploy.contractId, nonce: BigInt(order.nonce), action }));

beforeEach(() => {
  localStorage.clear();
  // jsdom brings its own Uint8Array, which Node's Buffer is not an instance of. Browsers have only one.
  vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer));
});
afterEach(() => {
  cleanup();
  forgetOwner();
  forgetTeam();
  vi.unstubAllGlobals();
});

describe("the visitor's own wallets", () => {
  it("opens the first one together with a kill switch, signed for exactly those rules", async () => {
    const { sent } = api();
    await create();
    const deploy = sent.deploy[0]!;
    expect(deploy).toMatchObject({ perTxUsd: 0.05, dailyUsd: 0.1, agent: SPONSOR, allowlist: [SUPPLIER, agentInfo.outsideSeller.payTo] });
    expect(deploy.killSwitch.saltHex).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(deploy)).not.toContain(owner().seedHex);
    const orders = buildOpeningOrders({
      networkPassphrase: NETWORK,
      contractId: deploy.contractId,
      policy: { agent: SPONSOR, dailyUsdCapE7: 1_000_000n, perTxUsdCapE7: 500_000n, minIntervalSecs: 0n, allowlist: deploy.allowlist, expiresAt: BigInt(deploy.expiresAt), revoked: false, keySigns: true },
      tokens: [
        { tokenId: XLM_SAC, symbol: "XLM" },
        { tokenId: USDC_SAC, symbol: "USDC" },
      ],
      reconciler: SPONSOR,
    });
    expect(orders).toHaveLength(deploy.signatures.length);
    for (const [i, o] of orders.entries()) expect(await verifies(deploy, { signatureHex: deploy.signatures[i] }, o)).toBe(true);
  });

  it("stops every wallet with one signature on the switch, then lets them go", async () => {
    const { sent } = api();
    await create();
    fireEvent.click(screen.getByTestId("open-another"));
    await waitFor(() => expect(screen.getByText("Wallet 2").getAttribute("aria-checked")).toBe("true"), { timeout: 4000 });
    await idle();
    expect(sent.deploy[1]!.killSwitch).toEqual({ contractId: sent.deploy[0]!.killSwitch.contractId });
    expect(sent.deploy[1]!.guardianPublicKeyHex).toBe(sent.deploy[0]!.guardianPublicKeyHex);

    fireEvent.click(screen.getByTestId("stop-all"));
    await waitFor(() => expect(screen.getByTestId("own-vault-state").textContent).toBe("STOPPED"));
    await idle();
    fireEvent.click(screen.getByText("Wallet 1"));
    expect(screen.getByTestId("own-vault-state").textContent).toBe("STOPPED");
    expect(sent.switch).toHaveLength(1);
    const freeze = buildSwitchAction({ networkPassphrase: NETWORK, contractId: owner().killSwitch.contractId, nonce: 0n, action: { type: "freeze_all" } });
    expect(await verifies(sent.deploy[0]!, sent.switch[0]!, freeze)).toBe(true);
    fireEvent.click(screen.getByText("Let my agents work again"));
    await waitFor(() => expect(screen.getByTestId("own-vault-state").textContent).toBe("ACTIVE"));
    expect(sent.actions).toHaveLength(0);
  });

  it("comes with a stop card whose secret only the paper holds", async () => {
    const { sent, card } = api();
    await create();
    const { cardSecretHex } = owner();
    expect(sent.deploy[0]!.killSwitch.cardHashHex).toBe(cardHash(cardSecretHex));
    expect(JSON.stringify(sent.deploy)).not.toContain(cardSecretHex);
    fireEvent.click(screen.getByTestId("show-card"));
    expect((await screen.findByTestId("paper-card")).textContent).toContain(`--secret ${cardSecretHex}`);

    // What the QR code holds, opened on another phone.
    const link = new URL(stopUrl(sent.deploy[0]!.killSwitch.contractId, cardSecretHex));
    const opened = openedCard(link as unknown as Location)!;
    cleanup();
    render(<StopPage {...opened} />);
    fireEvent.click(await screen.findByTestId("use-card"));
    await screen.findByRole("heading", { name: "Stopped." });
    expect(card()!.stoppedAt).toBe(77);
  });

  it("goes on after a stop by card only with a new card, and cancels what was approved before", async () => {
    const { sent, useCard } = api();
    await create();
    const old = owner().cardSecretHex;
    useCard();
    fireEvent.click(screen.getByTestId("stop-all")); // The page has not looked yet, so it finds out now.
    await waitFor(() => expect(owner().killSwitch.stoppedByCard).toBe(true));
    await idle();
    expect(sent.switch).toHaveLength(0);
    fireEvent.click(screen.getByTestId("stop-all"));
    await waitFor(() => expect(owner().killSwitch.frozen).toBe(false));
    const { cardSecretHex, killSwitch } = owner();
    expect(cardSecretHex).not.toBe(old);
    const order = sent.switch[0]!;
    expect(order).toMatchObject({ action: { type: "resume_all", newCardHashHex: cardHash(cardSecretHex) }, cancelPendingOn: [sent.deploy[0]!.contractId] });
    const call = buildSwitchAction({ networkPassphrase: NETWORK, contractId: killSwitch.contractId, nonce: 0n, action: order.action });
    expect(await verifies(sent.deploy[0]!, order, call)).toBe(true);
  });

  it("lets the server use the card after three refused payments, also when the server forgot it in between", async () => {
    const { sent, restart, holdLedger } = api();
    await create();
    const { cardSecretHex, killSwitch } = owner();
    const wallet = sent.deploy[0]!.contractId;
    fireEvent.click(screen.getByTestId("auto-stop"));
    await waitFor(() => expect(screen.getByTestId("auto-stop-count").textContent).toBe("On. 0 of 3 so far."));
    const left = { owner: killSwitch.contractId, vaultIds: [wallet], agent: SPONSOR, cardSecretHex };
    expect(sent.autoStop).toEqual([left]);

    restart();
    for (const refused of [1, 2]) {
      fireEvent.click(screen.getByTestId("agent-send"));
      await waitFor(() => expect(screen.getByTestId("auto-stop-count").textContent).toBe(`On. ${refused} of 3 so far.`));
      await waitFor(() => expect((screen.getByTestId("agent-send") as HTMLButtonElement).disabled).toBe(false));
    }
    // The first look found no rule, so the card was left once more, and only once.
    expect(sent.autoStop).toEqual([left, left]);
    const answer = holdLedger();
    fireEvent.click(screen.getByTestId("agent-send"));
    expect((await screen.findByTestId("auto-stopped")).textContent).toContain("tried 3 payments that you do not allow");
    // A second agent that looks before the ledger has answered the first one does not leave the used card again.
    await lookAtAutoStop();
    answer();
    await waitFor(() => expect((screen.getByTestId("agent-send") as HTMLButtonElement).disabled).toBe(false));
    expect(sent.autoStop).toEqual([left, left]);
    expect(owner().killSwitch).toMatchObject({ frozen: true, stoppedByCard: true });
    expect(owner().log.filter((l: { label: string }) => l.label.startsWith("Stopped after"))).toHaveLength(1);
  });

  it("takes the card back from the server when the owner turns it off", async () => {
    const { sent } = api();
    await create();
    fireEvent.click(screen.getByTestId("auto-stop"));
    await waitFor(() => expect(owner().autoStop).toBeTruthy());
    await idle();
    fireEvent.click(screen.getByTestId("auto-stop"));
    await waitFor(() => expect(owner().autoStop).toBeUndefined());
    expect(sent.autoStop.at(-1)).toEqual({ end: owner().killSwitch.contractId, cardSecretHex: owner().cardSecretHex });
  });

  it("refuses a link that lost its secret or a card that was replaced", async () => {
    const { sent } = api();
    await create();
    const id = sent.deploy[0]!.killSwitch.contractId as string;
    const first = owner().cardSecretHex;
    fireEvent.click(screen.getByTestId("replace-card"));
    await waitFor(() => expect(owner().cardSecretHex).not.toBe(first));
    cleanup();
    for (const secretHex of [first, ""]) {
      render(<StopPage owner={id} secretHex={secretHex} />);
      expect((await screen.findByRole("heading")).textContent).toBe("This card does not work");
      expect(screen.queryByTestId("use-card")).toBeNull();
      cleanup();
    }
  });

  it("puts all wallets under one cap, and a wallet opened later joins it", async () => {
    const { sent } = api();
    await create();
    expect(screen.queryByTestId("shared-cap")).toBeNull();
    fireEvent.click(screen.getByTestId("open-another"));
    await screen.findByTestId("shared-cap", {}, { timeout: 4000 });
    await idle();
    fireEvent.change(screen.getByTestId("shared-cap-usd"), { target: { value: "3" } });
    fireEvent.submit(screen.getByTestId("shared-cap"));
    await waitFor(() => expect(screen.getByTestId("shared-cap").textContent).toContain("$0.25 of $3"));
    await idle();
    const both = sent.deploy.map((d) => d.contractId);
    expect(sent.switch.at(-1)!.action).toEqual({ type: "set_shared_cap", capUsd: 3, wallets: both });

    fireEvent.click(screen.getByTestId("open-another"));
    await waitFor(() => expect(sent.deploy).toHaveLength(3), { timeout: 4000 });
    const third = sent.deploy[2]!;
    const call = buildSwitchAction({ networkPassphrase: NETWORK, contractId: third.killSwitch.contractId, nonce: BigInt(third.sharedCap.nonce), action: { type: "set_shared_cap", capUsdE7: 30_000_000n, wallets: [third.contractId] } });
    expect(await verifies(third, third.sharedCap, call)).toBe(true);
  });

  it("freezes one wallet, and signs again when it has moved on to another nonce", async () => {
    const { sent, moveOn } = api();
    await create();
    moveOn();
    fireEvent.click(screen.getByTestId("own-freeze"));
    await waitFor(() => expect(screen.getByTestId("own-vault-state").textContent).toBe("FROZEN"));
    expect(sent.actions.map((a) => a.nonce)).toEqual(["5", "7"]);
    expect(await walletOrder(sent.deploy[0]!, sent.actions[1]!, { type: "freeze" })).toBe(true);
    expect(await walletOrder(sent.deploy[0]!, sent.actions[1]!, { type: "unfreeze" })).toBe(false);
  });

  it("approves one refused payment and asks the agent again", async () => {
    const { sent } = api();
    await create();
    fireEvent.click(screen.getByText("Pay 1 XLM"));
    const result = await screen.findByTestId("agent-result");
    expect(result.textContent).toContain("over the $0.05 limit for one payment (#13)");
    expect(screen.getByTestId("refused-tx").getAttribute("href")).toBe("https://stellar.expert/cd");
    expect(sent.run[0]!.vaultId).toBe(sent.deploy[0]!.contractId);
    fireEvent.click(screen.getByTestId("approve-once"));
    await waitFor(() => expect(sent.run).toHaveLength(2));
    expect(sent.run[1]!.message).toBe("Pay our supplier 1 XLM.");
    const { action } = sent.actions[0]!;
    expect(action).toMatchObject({ type: "approve_payment", agent: SPONSOR, to: SUPPLIER, asset: "XLM", amountStroops: "10000000" });
    const payment = { agent: SPONSOR, to: SUPPLIER, tokenId: XLM_SAC, amountStroops: 10_000_000n, validUntil: BigInt(action.validUntil) };
    expect(await walletOrder(sent.deploy[0]!, sent.actions[0]!, { type: "approve_payment", payment })).toBe(true);
  });

  it("offers no exception while everything is stopped", async () => {
    api({ code: 24, name: "FleetLockedDown", qualifiedName: "TreasuryError::FleetLockedDown" });
    await create();
    fireEvent.click(screen.getByText("Pay 1 XLM"));
    expect((await screen.findByTestId("agent-result")).textContent).toContain("you stopped all your agents (#24)");
    expect(screen.queryByTestId("approve-once")).toBeNull();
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
    expect(sent.actions[0]!.action).toMatchObject({ type: "set_limits", perTxUsd: 0.5, dailyUsd: 1, allowlist: [SUPPLIER, agentInfo.outsideSeller.payTo] });
    await idle();
    fireEvent.click(screen.getByRole("radio", { name: "14.00 USDC" }));
    fireEvent.click(screen.getByText(/Send it back to the one that paid it in/));
    fireEvent.click(screen.getByText("Sign and send"));
    await waitFor(() => expect(sent.actions).toHaveLength(2));
    expect(sent.actions[1]!.action).toEqual({ type: "withdraw", to: SPONSOR, asset: "USDC", bucket: "ColdPq", amountStroops: "140000000" });
    expect(await walletOrder(sent.deploy[0]!, sent.actions[1]!, { type: "withdraw", to: SPONSOR, tokenId: USDC_SAC, bucket: "ColdPq", amountStroops: 140_000_000n })).toBe(true);
  });

  it("approves one customer number before the list opens, and drops the rule with the payee", async () => {
    const { sent } = api();
    await create();
    const exchange = Keypair.random().publicKey();
    const customer = new MuxedAccount(new Account(exchange, "0"), "77").accountId();
    fireEvent.change(screen.getByTestId("own-payee-add"), { target: { value: customer } });
    fireEvent.click(screen.getByText("Sign"));
    await waitFor(() => expect(owner().vaults[0].payees).toContain(customer));
    expect(sent.actions.map((a) => a.action.type)).toEqual(["set_payee_ids", "set_limits"]);
    expect(sent.actions[0]!.action).toMatchObject({ payee: exchange, ids: ["77"] });
    expect(sent.actions[1]!.action.allowlist).toContain(exchange);
    await idle();
    fireEvent.click(screen.getAllByText("Remove").at(-1)!);
    await waitFor(() => expect(sent.actions).toHaveLength(4));
    expect(sent.actions[2]!.action.allowlist).not.toContain(exchange);
    expect(sent.actions[3]!.action).toMatchObject({ type: "set_payee_ids", payee: exchange, ids: [] });
    await idle();
    // A customer number of an address that is approved plainly takes its place: the contract knows only one of the two.
    const instead = new MuxedAccount(new Account(SUPPLIER, "0"), "77").accountId();
    fireEvent.change(screen.getByTestId("own-payee-add"), { target: { value: instead } });
    fireEvent.click(screen.getByText("Sign"));
    await waitFor(() => expect(owner().vaults[0].payees).toEqual([agentInfo.outsideSeller.payTo, instead]));
    expect(sent.actions[4]!.action).toMatchObject({ type: "set_payee_ids", payee: SUPPLIER, ids: ["77"] });
  });

  it("puts one number on the ledger instead of the rules, and proves a refused payment to an approved payee", async () => {
    const { sent } = api({ code: 36, name: "LimitsNotShown", qualifiedName: "TreasuryError::LimitsNotShown" });
    await create();
    fireEvent.click(screen.getByTestId("hide-rules"));
    await waitFor(() => expect(owner().vaults[0].hidden).toBeTruthy());
    const { hidden, payees } = owner().vaults[0];
    const { action } = sent.actions[0]!;
    expect(action).toEqual({ type: "set_hidden_limits", agent: SPONSOR, rootHex: hidden.rootHex, expiresAt: action.expiresAt });
    expect(hiddenLimitsRoot({ recipients: payees, perPaymentUsdE7: 500_000n, perDayUsdE7: 1_000_000n, salt: BigInt(`0x${hidden.saltHex}`) })).toBe(hidden.rootHex);
    const policy = { agent: SPONSOR, dailyUsdCapE7: 0n, perTxUsdCapE7: 0n, minIntervalSecs: 0n, allowlist: [], hidden: { contractId: HIDDEN, rootHex: hidden.rootHex }, expiresAt: BigInt(action.expiresAt), revoked: false, keySigns: true };
    expect(await walletOrder(sent.deploy[0]!, sent.actions[0]!, { type: "set_limits", policy })).toBe(true);
    await idle();
    // The page's figures are the real ones although the ledger answers 0.
    expect((screen.getByTestId("own-limit-tx") as HTMLInputElement).value).toBe("0.05");

    // The agent tried 1 XLM, $0.20: over the hidden $0.05, so there is nothing to prove, only an exception to sign.
    fireEvent.click(screen.getByText("Pay 1 XLM"));
    await screen.findByTestId("approve-once");
    expect(screen.queryByTestId("prove-allowed")).toBeNull();
    expect(screen.getByTestId("agent-result").textContent).toContain("it is over the limits you hid: $0.05 for one payment, $0.1 in 24 hours (#36)");
    // With room for it, the proof is offered instead.
    fireEvent.change(screen.getByTestId("own-limit-tx"), { target: { value: "0.5" } });
    fireEvent.change(screen.getByTestId("own-limit-day"), { target: { value: "1" } });
    fireEvent.click(screen.getByText("Sign new limits"));
    await screen.findByTestId("prove-allowed");
    expect(sent.actions[1]!.action.rootHex).not.toBe(hidden.rootHex);
    expect(JSON.stringify(sent.actions)).not.toContain(payees[1]);

    // The key file carries them, and makes public again only what still matches the ledger.
    const file = JSON.stringify(keyFileOf(owner()));
    await idle();
    forgetOwner();
    await restoreKey(file);
    expect(owner().vaults[0]).toMatchObject({ perTxUsd: 0.5, dailyUsd: 1, payees, hidden: { saltHex: expect.any(String) } });
  });

  it("inside Telegram the key is also given and taken back as text", async () => {
    api();
    await create();
    await screen.findByText("Download my key");
    expect(screen.queryByText("Copy my key as text")).toBeNull();
    window.history.replaceState(null, "", "/?tg=1");
    try {
      const mine = owner();
      cleanup();
      render(<OwnVaultCard owner={mine} vault={mine.vaults[0]!} mode="plain" />);
      // jsdom has no clipboard, like a web view that keeps it closed.
      fireEvent.click(screen.getByText("Copy my key as text"));
      const text = ((await screen.findByTestId("key-text")) as HTMLTextAreaElement).value;
      expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(keyFileOf(mine))));
      cleanup();
      forgetOwner();
      render(<OwnAgents mode="plain" />);
      fireEvent.click(await screen.findByText("Paste the text of my key"));
      fireEvent.change(screen.getByTestId("restore-key-text"), { target: { value: text } });
      fireEvent.click(screen.getByText("Bring my wallets back"));
      await waitFor(() => expect(owner()?.vaults[0]?.contractId).toBe(mine.vaults[0]!.contractId));
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("says so when the contract divides deposits in another way than was chosen", async () => {
    api();
    await create();
    expect(screen.getByTestId("own-split").textContent).toBe("Of every deposit 70% goes to savings, 20% is locked and 10% is for the agent.");
    const [vault] = owner().vaults;
    cleanup();
    render(<OwnVaultCard owner={owner()} vault={{ ...vault, split: "active" }} mode="plain" />);
    expect(screen.getByTestId("own-split").textContent).toContain("That is not the split you chose");
  });

  it("adds test money and counts what somebody else sent", async () => {
    const { sent } = api();
    await create();
    fireEvent.click(screen.getByText("Add 20 test XLM"));
    await waitFor(() => expect(screen.getByTestId("own-vault-log").textContent).toContain("20 test XLM added"));
    await idle();
    fireEvent.click(screen.getByText("I sent it, count it in"));
    await waitFor(() => expect(screen.getByTestId("own-vault-log").textContent).toContain("3 USDC received"));
    expect(sent.deposits).toEqual([{ type: "test_xlm" }, { type: "collect" }]);
  });

  it("connects an agent of the visitor with its own key, and new limits then hold for both agents", async () => {
    const { sent } = api();
    await create();
    fireEvent.click(screen.getByTestId("connect-agent"));
    const card = await screen.findByTestId("connected-agent");
    const [wallet] = owner().vaults;
    const own = Keypair.fromSecret(wallet.ownAgentSecret).publicKey();
    expect(sent.actions[0]!.action).toMatchObject({ type: "set_limits", perTxUsd: 0.05, dailyUsd: 0.1, agent: own });
    expect(JSON.stringify(sent.actions)).not.toContain(wallet.ownAgentSecret);
    expect(card.textContent).toContain(`"PARSEC_VAULT_ID": "${wallet.contractId}"`);
    expect(card.textContent).toContain("/parsec-mcp.tgz");
    fireEvent.click(screen.getByText("Your own code"));
    expect(card.textContent).toContain(`address: "${wallet.contractId}"`);
    expect(card.textContent).toMatch(/allowedAssets: \[\{ network: "stellar:testnet", asset: "C[A-Z2-7]{55}" \}\]/);
    fireEvent.change(screen.getByTestId("own-limit-day"), { target: { value: "1" } });
    fireEvent.click(screen.getByText("Sign new limits"));
    await waitFor(() => expect(sent.actions).toHaveLength(3));
    expect(sent.actions.slice(1).map((a) => a.action.agent)).toEqual([SPONSOR, own]);
  });

  it("sets a reward aside for the leaked key, and a finder ends the key with the text it was in", async () => {
    const { sent } = api();
    await create();
    fireEvent.click(screen.getByTestId("connect-agent"));
    const card = await screen.findByTestId("connected-agent");
    const settings = card.querySelector("pre")!.textContent!;
    const [wallet] = owner().vaults;
    const own = Keypair.fromSecret(wallet.ownAgentSecret).publicKey();
    await waitFor(() => expect((screen.getByTestId("set-leak-reward") as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(screen.getByTestId("set-leak-reward"));
    await waitFor(() => expect(screen.getByTestId("leak-reward").textContent).toContain("gets 2 XLM"));
    const order = sent.actions[1]!;
    expect(order.action).toEqual({ type: "leak_reward", agent: own, asset: "XLM", amountStroops: "20000000" });
    expect(await walletOrder(sent.deploy[0]!, order, { type: "leak_reward", agent: own, tokenId: XLM_SAC, amountStroops: 20_000_000n })).toBe(true);
    cleanup();

    render(<FoundKeyPage />);
    fireEvent.change(screen.getByTestId("found-text"), { target: { value: "nothing here" } });
    expect(screen.getByTestId("found-page").textContent).toContain("I need the wallet");
    fireEvent.change(screen.getByTestId("found-text"), { target: { value: settings } });
    expect((await screen.findByTestId("found-reward")).textContent).toContain("Reward: 2 XLM");
    expect((screen.getByTestId("hand-in") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByTestId("found-to"), { target: { value: SUPPLIER } });
    fireEvent.click(screen.getByTestId("hand-in"));
    await screen.findByText("That key is dead.");
    const [report] = sent.reports;
    const message = buildLeakReportMessage({ networkPassphrase: NETWORK, contractId: wallet.contractId, finder: SUPPLIER });
    expect(Keypair.fromPublicKey(own).verify(Buffer.from(message), Buffer.from(report!.signatureHex, "hex"))).toBe(true);
    expect(JSON.stringify(report)).not.toContain(wallet.ownAgentSecret);
    cleanup();

    render(<OwnAgents mode="plain" />);
    expect((await screen.findByTestId("key-handed-in")).textContent).toContain("Make a new key");
  });

  it("brings the wallets back from the key file, and takes none that belong to another key", async () => {
    api();
    await create();
    const file = JSON.stringify(keyFileOf(owner()));
    const { contractId } = owner().vaults[0];
    forgetOwner();
    await screen.findByTestId("own-vault-create");
    await restoreKey(JSON.stringify({ ...JSON.parse(file), guardianSeedHex: "11".repeat(32) }));
    expect(await screen.findByText("No wallet on Stellar Testnet belongs to this key")).toBeTruthy();
    await restoreKey("not a key");
    expect(await screen.findByText("That is not a Parsec key file")).toBeTruthy();
    await restoreKey(file);
    await screen.findByTestId("own-vault");
    expect(owner()).toMatchObject({ selected: contractId, vaults: [{ contractId, nonce: "5", payees: [SUPPLIER, agentInfo.outsideSeller.payTo] }] });
  });

  it("opens three wallets, gives every agent its job, and stops all of them with one order", async () => {
    const { sent } = api();
    render(<OwnAgents mode="plain" />);
    fireEvent.click(await screen.findByTestId("open-team"));
    await waitFor(() => expect(sent.deploy).toHaveLength(3), { timeout: 8000 });
    expect(sent.requests).toHaveLength(1);
    await waitFor(() => expect(screen.queryByTestId("open-team")).toBeNull(), { timeout: 4000 });
    expect(owner().vaults.map((v: { job: string }) => v.job)).toEqual(["buyer", "prices", "invoices"]);
    // Each message went to the wallet of its own job. A real invoice comes first, then the bad one.
    const to = (job: number) => sent.run.filter((r) => r.vaultId === sent.deploy[job]!.contractId).map((r) => r.message as string);
    const first = (job: number) => to(job)[0]!;
    await waitFor(() => expect(to(2)[1]).toContain("Our payment address has changed"));
    expect(first(2)).toContain("Please pay the usual supplier");
    expect(first(0)).toContain("Buy one API call");
    expect(first(1)).toContain("price of XLM");
    fireEvent.click(screen.getByTestId("stop-all"));
    await waitFor(() => expect(owner().killSwitch.frozen).toBe(true));
    expect(sent.switch).toHaveLength(1);
    expect(sent.switch[0]!.action.type).toBe("freeze_all");
    expect(screen.getByTestId("job-invoices").textContent).toContain("The wallet said no");
  }, 20_000);

  it("lets agents at rest try once more after the stop, so that the wallets show their answer", async () => {
    const { sent } = api();
    render(<OwnAgents mode="plain" />);
    fireEvent.click(await screen.findByTestId("open-team"));
    await screen.findByTestId("start-team", undefined, { timeout: 15_000 });
    const before = sent.run.length;
    fireEvent.click(screen.getByTestId("stop-all"));
    await waitFor(() => expect(sent.run).toHaveLength(before + 3), { timeout: 4000 });
    await waitFor(() => expect(screen.getByTestId("job-buyer").textContent).toContain("resting"));
    expect(sent.run).toHaveLength(before + 3);
  }, 30_000);

  it("counts what stolen keys could spend: the smaller of cap and balance, for every key, under the shared cap", () => {
    const vault = { dailyUsd: 0.1, buckets: { agent_hot: "20000000" }, usdcBuckets: { agent_hot: "500000" } };
    const of = (vaults: unknown[], capUsd?: number) => exposureUsd({ vaults, killSwitch: { sharedCap: capUsd === undefined ? null : { capUsd } } } as unknown as Owner, 0.2);
    expect(of([vault, vault, vault])).toBeCloseTo(0.3);
    expect(of([vault, vault, vault], 0.15)).toBeCloseTo(0.15);
    expect(of([{ ...vault, ownAgentSecret: "S" }])).toBeCloseTo(0.2);
    expect(of([{ ...vault, buckets: { agent_hot: "1000000" }, usdcBuckets: null }])).toBeCloseTo(0.02);
    expect(exposureUsd({ vaults: [vault], killSwitch: { sharedCap: null } } as unknown as Owner, null)).toBeNull();
  });

  it("refuses limits outside the API's range before anything is signed, and reads amounts exactly", () => {
    expect(limitsProblem({ perTxUsd: 0, dailyUsd: 1 }, limits)).toMatch(/one payment/);
    expect(limitsProblem({ perTxUsd: 2, dailyUsd: 1 }, limits)).toMatch(/24-hour/);
    expect(limitsProblem({ perTxUsd: NaN, dailyUsd: 1 }, limits)).toMatch(/one payment/);
    expect(limitsProblem({ perTxUsd: 1, dailyUsd: 5 }, limits)).toBeNull();
    expect([toStroops("1"), toStroops("0.05"), toStroops("0.0000001")]).toEqual([10_000_000n, 500_000n, 1n]);
  });
});

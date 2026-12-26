import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { Keypair, hash, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import type { AccountSigner, SmartAccountView } from "@parsec/sdk/browser";
import { verdictOf } from "../src/components/AddressCheck.js";
import { ProtectAccount } from "../src/components/ProtectAccount.js";
import type { ParsecState } from "../src/types.js";

const C = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const USD_POLICY = "CAN7XPJ5B72K6MN6I6QZL64CF3QLL4IKCBUUBBHRLYPYA4XGQQHFTDYL";
const CARD = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
const XLM = "CBPW3YCL2BEWQUKOBMQNGICJ237SUMQHVFGMYGUSGHNIPGK6HI2NLPDE";
const [owner, shop, stranger, sponsor] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
const CONFIG = {
  enabled: true, canOpen: true, networkPassphrase: "Test SDF Network ; September 2015", deployer: sponsor.publicKey(), verifierId: CARD, usdPolicyId: USD_POLICY, stopCardId: CARD, priceGuardId: CARD,
  tokens: [{ code: "XLM", contractId: XLM }], payee: shop.publicKey(), stranger: stranger.publicKey(),
};
const wallet = vi.hoisted(() => ({ asked: [] as Array<[string, string]>, sign: (_x: string): Uint8Array => new Uint8Array(64) }));
vi.mock("../src/stellarWallet.js", () => ({ signWithWallet: async (x: string, who: string) => (wallet.asked.push([x, who]), wallet.sign(x)) }));
const ledger = vi.hoisted(() => ({ view: null as unknown }));
vi.mock("@parsec/sdk/browser", async (real) => ({ ...(await real<object>()), readContract: async () => ledger.view ?? Promise.reject(new Error("no answer")) }));

type Sent = { url: string; body: { calls: Array<{ contract: string; method: string; args: string[] }>; auth: string[]; probe?: unknown } };
let sent: Sent[];
let limited: boolean;
let card: { hashHex: string; stoppedAt: number | null } | null;

beforeEach(() => {
  [sent, limited, card] = [[], false, null];
  wallet.asked.length = 0;
  wallet.sign = (x) => new Uint8Array(owner.sign(hash(Buffer.from(x, "base64"))));
  // jsdom brings its own Uint8Array, which Node's Buffer is not an instance of. Browsers have only one.
  vi.stubGlobal("Uint8Array", Object.getPrototypeOf(Buffer));
  vi.spyOn(rpc.Server.prototype, "getHealth").mockResolvedValue({ status: "healthy", latestLedger: 100, oldestLedger: 1, ledgerRetentionWindow: 99 });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      const json = (x: unknown) => new Response(JSON.stringify(x));
      if (url === "/api/smart-accounts" && !init) return json(CONFIG);
      if (/^\/api\/stop-cards\/[A-Z0-9]+$/.test(url)) return json({ stopCardId: CARD, card });
      const body = JSON.parse(String(init!.body));
      sent.push({ url, body });
      if (url.endsWith("/stop")) return json({ already: false, explorerUrl: "https://x/stop" });
      if (url === "/api/smart-accounts") return json({ contractId: C, txHash: "aa", explorerUrl: "https://x/open" });
      if (body.calls[0].method === "add_policy") limited = true;
      const to = body.calls[0].method === "transfer" && String(scValToNative(xdr.ScVal.fromXDR(body.calls[0].args[1], "base64")));
      return json(limited && to === stranger.publicKey() ? { status: "refused", refusal: { by: USD_POLICY, code: 7, qualifiedName: "UsdPolicyError::RecipientNotAllowed" }, error: "x", txHash: "bb", explorerUrl: "https://x/no" } : { status: "done", txHash: "cc", explorerUrl: "https://x/yes" });
    })
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  localStorage.clear();
  window.history.replaceState(null, "", "/");
});

const press = async (id: string) => fireEvent.click(await screen.findByTestId(id));
const page = () => render(<ProtectAccount state={{ contracts: {}, wasmHashes: {} } as unknown as ParsecState} onBack={() => undefined} />);

describe("a trial account", () => {
  it("pays a stranger, gets limits, and refuses the same payment", async () => {
    page();
    await waitFor(() => expect((screen.getByTestId("open-trial") as HTMLButtonElement).disabled).toBe(false));
    await press("open-trial");
    expect((await screen.findByTestId("step-limits")).textContent).toMatch(/First see what the agent can do/);
    await press("pay-before");
    expect((await screen.findByTestId("before")).textContent).toMatch(/PAID.*500 XLM to a stranger/);
    expect(sent.at(-1)!.body.probe).toBeUndefined();
    await press("attach-limits");
    await press("pay-after");
    expect((await screen.findByTestId("after")).textContent).toMatch(/REFUSED.*not on the list of payees/);
    const [, before, attach, after] = sent;
    expect(attach!.body.calls.map((c) => c.method)).toEqual(["add_policy", "add_policy"]);
    expect(after!.body.calls).toEqual(before!.body.calls);
    expect(after!.body.probe).toBeDefined();

    // No key and no secret of the card goes to the server.
    const saved = JSON.parse(localStorage.getItem("parsec-trial-account")!);
    for (const secret of [saved.trial.ownerSecret, saved.trial.agentSecret, saved.cardSecretHex]) expect(JSON.stringify(sent)).not.toContain(secret);

    await press("stop");
    await press("reopen");
    await waitFor(() => expect(screen.getByTestId("trial-log").textContent).toMatch(/opened the account again/));
    expect(sent.at(-1)!.body.calls[0]!.method).toBe("reopen");

    // A reload keeps the account and the comparison.
    cleanup();
    page();
    expect((await screen.findByTestId("before")).textContent).toMatch(/PAID/);
    expect(screen.getByTestId("after").textContent).toMatch(/REFUSED/);
  });
});

describe("an account the visitor has", () => {
  const key = (n: string): AccountSigner => ({ kind: "key", verifier: CARD, publicKeyHex: n.repeat(64) });
  const rule = (id: number, name: string, signers: AccountSigner[], over = {}) => ({ id, name, scope: "anything" as const, onlyContract: null, signers, policies: [], validUntil: null, limits: null, stopCard: false, open: true, ...over });
  const limits = { perPaymentUsd: 0.5, perDayUsd: 5, spentTodayUsd: 1, payees: [shop.publicKey()] };
  const byWallet: AccountSigner = { kind: "address", address: owner.publicKey() };
  const account = (...rules: SmartAccountView["rules"]): SmartAccountView => ({ kind: "smart_account", balances: [{ code: "XLM", amount: 12 }], rules });
  const open = () => {
    window.history.replaceState(null, "", `/?view=protect&address=${C}`);
    page();
  };

  it("gets limits with one order of the owner's wallet", async () => {
    ledger.view = account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")]));
    open();
    await press("limit-rule-1");
    fireEvent.change(screen.getByLabelText("The one address it may pay"), { target: { value: shop.publicKey() } });
    await press("attach-limits");
    expect((await screen.findByTestId("paper-card")).textContent).toContain(C);
    expect(wallet.asked.map(([, who]) => who)).toEqual([owner.publicKey(), owner.publicKey()]);
    expect(sent[0]!.body.auth).toHaveLength(4);
  });

  it("accepts comma decimal limits such as 1,5 and rejects ambiguous 1,000", async () => {
    ledger.view = account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")]));
    open();
    await press("limit-rule-1");
    fireEvent.change(screen.getByLabelText("Dollars per payment"), { target: { value: "1,000" } });
    fireEvent.change(screen.getByLabelText("Dollars in 24 hours"), { target: { value: "5,5" } });
    fireEvent.change(screen.getByLabelText("The one address it may pay"), { target: { value: shop.publicKey() } });
    await press("attach-limits");
    expect(screen.getByText("Both limits have to be above $0.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Dollars per payment"), { target: { value: "1,5" } });
    await press("attach-limits");
    expect((await screen.findByTestId("paper-card")).textContent).toContain(C);
  });

  it("does not call an order failed that went through when the rules cannot be read afterwards", async () => {
    ledger.view = account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")]));
    wallet.sign = (x) => ((ledger.view = null), new Uint8Array(owner.sign(hash(Buffer.from(x, "base64")))));
    open();
    await press("limit-rule-1");
    fireEvent.change(screen.getByLabelText("The one address it may pay"), { target: { value: shop.publicKey() } });
    await press("attach-limits");
    expect(await screen.findByText(/It went through\. Stellar's server did not answer/)).toBeTruthy();
    expect(screen.getByTestId("paper-card").textContent).toContain(C);
  });

  it("keeps the card that is there when another agent comes, and says when it was used", async () => {
    card = { hashHex: "ee".repeat(32), stoppedAt: null };
    ledger.view = account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")], { open: false, limits, stopCard: true, policies: [USD_POLICY, CARD] }));
    open();
    expect((await screen.findByTestId("own-account")).textContent).toMatch(/\$0\.50 per payment, \$5\.00 in 24 hours, 1 payee, stop card/);
    await press("new-agent");
    fireEvent.change(screen.getByLabelText("The one address it may pay"), { target: { value: shop.publicKey() } });
    await press("attach-limits");
    await screen.findByText(/shown once and kept nowhere/);
    expect(screen.queryByTestId("paper-card")).toBeNull();
    const policies = scValToNative(xdr.ScVal.fromXDR(sent[0]!.body.calls[0]!.args[4]!, "base64")) as Record<string, { card_hash: Uint8Array }>;
    expect(Buffer.from(policies[CARD]!.card_hash).toString("hex")).toBe("ee".repeat(32));

    cleanup();
    card = { hashHex: "ee".repeat(32), stoppedAt: 90 };
    open();
    fireEvent.click(await screen.findByText("Open again with my wallet"));
    await screen.findByText(/open again, with a new card/);
    expect(sent.at(-1)!.body.calls[0]!.method).toBe("reopen");
  });

  it("warns when the same key has a second rule without limits", async () => {
    ledger.view = account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")], { open: false, limits, policies: [USD_POLICY] }), rule(2, "old rule", [key("a")]));
    open();
    expect((await screen.findByTestId("own-account")).textContent).toMatch(/same key also signs for "old rule", which has no limits/);
  });

  it("shows the lines for the owner's app when no wallet can sign", async () => {
    ledger.view = account(rule(0, "owner", [key("b")]), rule(1, "agent", [key("a")]));
    open();
    await press("limit-rule-1");
    expect(screen.getByTestId("own-account").textContent).toMatch(/only that app can sign.*accountCallToSign/s);
  });

  it("is told apart from an ordinary account and from a Parsec wallet", async () => {
    page();
    fireEvent.change(await screen.findByTestId("own-address"), { target: { value: owner.publicKey() } });
    await waitFor(() => expect((screen.getByTestId("own-look-up") as HTMLButtonElement).disabled).toBe(false));
    await press("own-look-up");
    expect(screen.getByTestId("protect-account").textContent).toMatch(/one key for everything and cannot take limits/);
    ledger.view = { kind: "wallet" };
    fireEvent.change(screen.getByTestId("own-address"), { target: { value: C } });
    await press("own-look-up");
    await screen.findByText(/That is a Parsec wallet/);
  });

  it("is judged by what its agent's key can take", () => {
    const said = (v: SmartAccountView) => [verdictOf(v).title, ...verdictOf(v).lines].join(" ");
    expect(said(account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")])))).toMatch(/^Everything.*rule "agent" takes all of it: 12 XLM/);
    expect(said(account(rule(0, "owner", [byWallet])))).toMatch(/^Everything.*rule "owner"/);
    expect(said(account(rule(0, "owner", [byWallet, key("a")])))).toMatch(/One key is not enough.*2 signatures/);
    expect(said(account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")], { open: false, limits, stopCard: true })))).toMatch(/^\$4\.00 today.*\$0\.50 per payment.*A stop card/);
    expect(said(account(rule(0, "owner", [byWallet]), rule(1, "agent", [key("a")], { open: false, policies: [XLM] })))).toMatch(/Its own policies decide/);
  });
});

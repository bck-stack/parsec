import { StrKey } from "@stellar/stellar-sdk";

/** What the paid `POST /api/x402/payee-report` resource sells: public facts about a Stellar account, read live from Horizon. */
export interface PayeeReport {
  address: string;
  exists: boolean;
  createdAt: string | null;
  ageDays: number | null;
  xlmBalance: string | null;
  homeDomain: string | null;
  signers: number | null;
  /** Among the latest {@link REPORT_OPERATIONS} operations. */
  recentOperations: number;
  paymentsSent: number;
  paymentsReceived: number;
  lastActiveAt: string | null;
  /** Plain-language warnings, empty when nothing stands out. */
  flags: string[];
  source: string;
}

export const REPORT_OPERATIONS = 50;
const HORIZON_TIMEOUT_MS = 8_000;

interface HorizonOperation {
  created_at: string;
  type: string;
  from?: string;
  to?: string;
  source_account?: string;
  asset_balance_changes?: Array<{ from?: string; to?: string }>;
}

export async function buildPayeeReport(params: { address: string; horizonUrl: string; fetchImpl?: typeof fetch; nowMs?: number }): Promise<PayeeReport> {
  const { address, horizonUrl } = params;
  if (!StrKey.isValidEd25519PublicKey(address)) throw new Error("address must be a Stellar account (G...)");
  const doFetch = params.fetchImpl ?? fetch;
  const get = async <T>(path: string): Promise<T | null> => {
    const res = await doFetch(`${horizonUrl.replace(/\/$/, "")}${path}`, { signal: AbortSignal.timeout(HORIZON_TIMEOUT_MS) });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`Horizon answered HTTP ${res.status}`);
    return (await res.json()) as T;
  };
  type Page = { _embedded: { records: HorizonOperation[] } };
  const [account, first, latest] = await Promise.all([
    get<{ balances: Array<{ asset_type: string; balance: string }>; home_domain?: string; signers: unknown[] }>(`/accounts/${address}`),
    get<Page>(`/accounts/${address}/operations?order=asc&limit=1`),
    get<Page>(`/accounts/${address}/operations?order=desc&limit=${REPORT_OPERATIONS}`),
  ]);
  const base = { address, source: horizonUrl };
  if (!account) {
    return {
      ...base,
      exists: false,
      createdAt: null,
      ageDays: null,
      xlmBalance: null,
      homeDomain: null,
      signers: null,
      recentOperations: 0,
      paymentsSent: 0,
      paymentsReceived: 0,
      lastActiveAt: null,
      flags: ["this account does not exist on the network"],
    };
  }
  const operations = latest?._embedded.records ?? [];
  const createdAt = first?._embedded.records[0]?.created_at ?? null;
  const now = params.nowMs ?? Date.now();
  const ageDays = createdAt ? Math.floor((now - Date.parse(createdAt)) / 86_400_000) : null;
  const touches = (op: HorizonOperation, side: "from" | "to") => op[side] === address || (op.asset_balance_changes ?? []).some((c) => c[side] === address);
  const paymentsSent = operations.filter((op) => touches(op, "from")).length;
  const paymentsReceived = operations.filter((op) => touches(op, "to")).length;
  const flags: string[] = [];
  if (ageDays !== null && ageDays < 1) flags.push("created less than one day ago");
  if (operations.length <= 1) flags.push("no activity since it was created");
  if (!account.home_domain) flags.push("no home domain, so no published owner");
  return {
    ...base,
    exists: true,
    createdAt,
    ageDays,
    xlmBalance: account.balances.find((b) => b.asset_type === "native")?.balance ?? "0",
    homeDomain: account.home_domain || null,
    signers: account.signers.length,
    recentOperations: operations.length,
    paymentsSent,
    paymentsReceived,
    lastActiveAt: operations[0]?.created_at ?? null,
    flags,
  };
}

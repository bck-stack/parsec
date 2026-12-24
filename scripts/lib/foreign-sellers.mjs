/** x402 sellers on Stellar Testnet run by other teams. Nothing in Parsec was arranged with them. */
export const FOREIGN_SELLERS = [
  { name: "SorobanScan", what: "live XLM price", url: "https://prices-api.sorobanscan.com/x402/v1/assets/native/price" },
  { name: "Qustody", what: "post-quantum readiness brief", url: "https://qustody-site.vercel.app/api/paid/pq-brief" },
];

/** The first `exact` price on Stellar Testnet in a seller's 402 answer. */
export async function readPrice(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  const header = res.headers.get("payment-required");
  const terms = header ? JSON.parse(Buffer.from(header, "base64").toString("utf8")) : await res.json();
  const accept = terms.accepts?.find((a) => a.scheme === "exact" && a.network === "stellar:testnet");
  if (res.status !== 402 || !accept) throw new Error(`${url} answered HTTP ${res.status} without a Testnet price`);
  return { payTo: accept.payTo, amount: accept.amount, asset: accept.asset };
}

import http from "node:http";
import { Mppx, Store, stellar, close } from "@stellar/mpp/channel/server";

/**
 * Minimal HTTP 402 seller using unmodified @stellar/mpp@0.7.1 channel mode.
 *
 * The buyer's Parsec vault deploys and funds an unmodified stellar-experimental/one-way-channel
 * contract (from = vault, to = SELLER_ADDRESS) with one ML-DSA-65 owner signature. The buyer's
 * agent then signs off-chain commitments with COMMITMENT_PUBLIC_KEY via @stellar/mpp/channel/client
 * and mppx. Calling POST /close settles the latest commitment on Testnet and automatically returns
 * the unspent remainder to the buyer's Parsec vault.
 */

const CHANNEL_ID = process.env.CHANNEL_ID;
const COMMITMENT_PUBLIC_KEY = process.env.COMMITMENT_PUBLIC_KEY;
const SELLER_ADDRESS = process.env.SELLER_ADDRESS;
const SELLER_SECRET = process.env.SELLER_SECRET;
const TOKEN_SAC = process.env.TOKEN_SAC ?? "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const RPC_URL = process.env.RPC_URL ?? "https://soroban-testnet.stellar.org";
const SECRET_KEY = process.env.MPP_SECRET_KEY ?? "parsec-example-channel-seller-secret";
const PORT = Number(process.env.PORT ?? "4021");

if (!CHANNEL_ID || !COMMITMENT_PUBLIC_KEY || !SELLER_ADDRESS) {
  console.error("Set CHANNEL_ID, COMMITMENT_PUBLIC_KEY, and SELLER_ADDRESS before starting.");
  process.exit(1);
}

const store = Store.memory();
let latestCommitment = null;

const mppx = Mppx.create({
  secretKey: SECRET_KEY,
  methods: [
    stellar.channel({
      channel: CHANNEL_ID,
      commitmentKey: COMMITMENT_PUBLIC_KEY,
      recipient: SELLER_ADDRESS,
      currency: TOKEN_SAC,
      store,
      network: "stellar:testnet",
      rpcUrl: RPC_URL,
    }),
  ],
});

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", `http://127.0.0.1:${PORT}`);

  if (req.method === "POST" && url.pathname === "/close") {
    if (!SELLER_SECRET || !latestCommitment) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "SELLER_SECRET and at least one verified voucher are required" }));
      return;
    }
    try {
      const txHash = await close({
        channel: CHANNEL_ID,
        amount: BigInt(latestCommitment.amount),
        signature: Buffer.from(latestCommitment.signature, "hex"),
        feePayer: { envelopeSigner: SELLER_SECRET },
        network: "stellar:testnet",
        rpcUrl: RPC_URL,
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ closed: true, txHash, settledStroops: latestCommitment.amount }));
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  const amount = url.searchParams.get("amount") ?? "0.01";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
  }
  const webReq = new Request(url.toString(), { method: req.method, headers });
  const result = await mppx.channel({ amount, description: `Prepaid shop call (${amount} XLM)` })(webReq);
  if (result.status === 402) {
    res.writeHead(402, Object.fromEntries(result.challenge.headers.entries()));
    res.end(await result.challenge.text());
    return;
  }
  const auth = req.headers.authorization;
  const match = auth ? /Payment\s+([A-Za-z0-9_-]+)/.exec(auth) : null;
  if (match) {
    const parsed = JSON.parse(Buffer.from(match[1], "base64url").toString("utf8"));
    latestCommitment = parsed.payload;
  }
  const ok = result.withReceipt(Response.json({ ok: true, paid: amount, channel: CHANNEL_ID }));
  res.writeHead(200, Object.fromEntries(ok.headers.entries()));
  res.end(await ok.text());
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`Unmodified @stellar/mpp channel seller listening on http://127.0.0.1:${PORT}`);
});

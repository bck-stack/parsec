import { StellarSdk } from "../../packages/sdk/dist/index.js";
import { sendSigned, withRpcRetry } from "../../packages/sdk/dist/rpc-retry.js";

/** A script runs for minutes and has nobody waiting for a page, so it waits longer than the API does. */
const PATIENCE_MS = [1_000, 3_000, 8_000, 15_000, 30_000, 60_000];

// The clients the SDK makes for itself take the calls from here, so they wait as long.
withRpcRetry(StellarSdk.rpc.Server.prototype, PATIENCE_MS);

/** An RPC client that waits and asks again while the node is busy or the connection drops. */
export function patientServer(url) {
  const server = new StellarSdk.rpc.Server(url);
  // `sendSigned` calls the original and resends the same signed envelope, which the ledger can apply only once.
  const plain = Object.create(server, { sendTransaction: { value: server.sendTransaction.bind(server) } });
  server.sendTransaction = async (tx) => ({ status: "PENDING", ...(await sendSigned(plain, tx, PATIENCE_MS)) });
  return server;
}

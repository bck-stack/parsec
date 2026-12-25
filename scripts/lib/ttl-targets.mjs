// Live-until ledgers of the entries in `buildTtlTargets` (apps/api/src/ttl.ts), for
// scripts/extend-ttl.mjs and scripts/verify-all.mjs. Needs a built API (`pnpm build`).
import { buildTtlTargets, isDeployed } from "../../apps/api/dist/ttl.js";

/** How many contracts the deployment has, as `GET /api/stats` counts them. */
export const deployedCount = (deploy) => buildTtlTargets(deploy).filter(isDeployed).length;

/** Contract instances and WASM code entries, which must all exist. */
export const requiredTargets = (deploy) => buildTtlTargets(deploy).filter((t) => t.required);
/** Data entries. The ones a contract never wrote do not exist on the ledger; callers report and skip those. */
export const dataTargets = (deploy) => buildTtlTargets(deploy).filter((t) => !t.required);

/** Reads live-until ledgers for many keys (chunked to stay under the RPC 200-key limit). */
export async function readLiveUntil(server, targets) {
  const idOf = (key) => key.toXDR("base64");
  const byKey = new Map();
  let latest = 0;
  for (let i = 0; i < targets.length; i += 100) {
    const res = await server.getLedgerEntries(...targets.slice(i, i + 100).map((t) => t.key));
    latest = Math.max(latest, res.latestLedger);
    for (const e of res.entries) byKey.set(idOf(e.key), e.liveUntilLedgerSeq ?? null);
  }
  return { latest, ttl: targets.map((t) => byKey.get(idOf(t.key)) ?? null) };
}

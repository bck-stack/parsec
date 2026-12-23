import { describe, expect, it } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import type { DeploymentInfo } from "../src/config.js";
import { buildTtlTargets } from "../src/ttl.js";
// @ts-expect-error plain JS module shared by the extend:ttl and verify:live scripts
import { buildInstanceAndCodeTargets, buildPersistentDataCandidates } from "../../../scripts/lib/ttl-targets.mjs";

const contractId = (n: number) => StellarSdk.StrKey.encodeContract(Buffer.alloc(32, n));

function deployment(extra: Partial<DeploymentInfo["contracts"]> = {}): DeploymentInfo {
  const vaults = [contractId(10), contractId(11), contractId(12)];
  return {
    network: "testnet",
    rpcUrl: "https://soroban-testnet.stellar.org",
    networkPassphrase: StellarSdk.Networks.TESTNET,
    sponsorPublicKey: StellarSdk.Keypair.random().publicKey(),
    agentPublicKey: StellarSdk.Keypair.random().publicKey(),
    contracts: {
      priceGuardId: contractId(1),
      fleetManagerId: contractId(2),
      channelId: contractId(3),
      treasuryVaults: vaults,
      xlmSacId: contractId(4),
      usdcSacId: contractId(5),
      reflectorOracleId: contractId(6),
      ...extra,
    },
    wasmHashes: { priceGuard: "01".repeat(32), treasury: "02".repeat(32), lockdown: "03".repeat(32), channel: "04".repeat(32), fleetManager: "05".repeat(32) },
    sampleMuxedAddress: "",
    activeChannelId: "1",
    recentTxs: [],
  };
}

const ids = (targets: Array<{ name: string; key: { toXDR(): Buffer } }>) =>
  targets.map((t) => `${t.name} ${Buffer.from(t.key.toXDR()).toString("base64")}`).sort();

describe("TTL targets of the API and of the maintenance scripts", () => {
  it.each([
    ["3 vaults only", {}],
    [
      "25-vault fleet, x402 vault and RedStone adapter",
      {
        x402VaultId: contractId(7),
        redstoneAdapterId: contractId(8),
        fleetVaults: Array.from({ length: 25 }, (_, i) => contractId(10 + i)),
      },
    ],
  ])("produce byte-identical ledger keys: %s", (_name, extra) => {
    const deploy = deployment(extra);
    const scripts = [...buildInstanceAndCodeTargets(StellarSdk, deploy), ...buildPersistentDataCandidates(StellarSdk, deploy)];
    expect(ids(buildTtlTargets(deploy))).toEqual(ids(scripts));
  });
});

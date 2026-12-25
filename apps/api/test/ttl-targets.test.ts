import { describe, expect, it } from "vitest";
import * as StellarSdk from "@stellar/stellar-sdk";
import type { DeploymentInfo } from "../src/config.js";
import { readFileSync } from "node:fs";
import type { RecordedRun } from "@parsec/sdk";
import { buildTtlTargets } from "../src/ttl.js";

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

describe("TTL targets", () => {
  it("cover every contract, every WASM and the balances in both tokens, each key once", () => {
    const deploy = deployment({
      x402VaultId: contractId(7),
      redstoneAdapterId: contractId(8),
      batchId: contractId(9),
      fleetVaults: Array.from({ length: 25 }, (_, i) => contractId(10 + i)),
    });
    const targets = buildTtlTargets(deploy);
    const required = targets.filter((t) => t.required);
    // 6 shared contracts and 25 fleet vaults, the first 3 of which are Alpha, Beta and Gamma.
    expect(required.filter((t) => t.kind === "instance").map((t) => t.ref).sort()).toEqual(
      [...Object.values({ ...deploy.contracts, xlmSacId: "", usdcSacId: "", reflectorOracleId: "" }).flat().filter(Boolean)].filter((id, i, all) => all.indexOf(id) === i).sort()
    );
    expect(required.filter((t) => t.kind === "code").map((t) => t.ref)).toEqual(Object.values(deploy.wasmHashes));
    const names = targets.map((t) => t.name);
    for (const entry of ["AgentHot XLM", "AgentHot USDC", "TokenDecimals USDC"]) expect(names).toContain(`x402Vault ${entry}`);
    expect(new Set(targets.map((t) => t.key.toXDR("base64"))).size).toBe(targets.length);
  });

  it("cover every contract whose code the check page reads", () => {
    const recorded = JSON.parse(readFileSync(new URL("../../../deployments/testnet.json", import.meta.url), "utf8")) as DeploymentInfo & RecordedRun;
    const [p, refs] = [recorded.proofs, new Set(buildTtlTargets(recorded).map((t) => t.ref))];
    for (const id of [p.killSwitch.killSwitchId, p.killSwitch.openZeppelinAccount.contractId, p.stopCard.openZeppelinAccount.contractId, p.usdPolicy.account, p.existingAccount.account]) expect(refs).toContain(id);
  });

  it("leave out what a small deployment does not have", () => {
    expect(buildTtlTargets(deployment()).filter((t) => t.kind === "instance")).toHaveLength(6);
  });
});

import { Address, Contract, nativeToScVal, xdr } from "@stellar/stellar-sdk";
import type { DeploymentInfo } from "./config.js";

/**
 * Ledger keys that keep the live deployment usable: every contract instance (all fleet vaults
 * included), the WASM code entries, and the persistent data the demo relies on. `pnpm extend:ttl`
 * and `pnpm verify:live` read the same list from the built API.
 */
export interface TtlTarget {
  name: string;
  kind: "instance" | "code" | "data";
  /** Contract ID, or the hash of a WASM entry. */
  ref: string;
  key: xdr.LedgerKey;
  required: boolean;
}

/** Contracts of the deployment. The accounts of single proofs are kept alive too, but are no part of it. */
export const isDeployed = (t: TtlTarget): boolean => t.kind === "instance" && !t.name.startsWith("proof");

/** TTL floor (about 7 days), the same as `scripts/verify-all.mjs`. */
export const TTL_FLOOR_LEDGERS = 120_960;

function dataKey(name: string, ...args: xdr.ScVal[]): xdr.ScVal {
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...args]);
}

function persistentKey(contractId: string, key: xdr.ScVal): xdr.LedgerKey {
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key,
      durability: xdr.ContractDataDurability.fromName("persistent"),
    })
  );
}

/** What a wallet cannot do without: itself, its token books and what it knows about these agents. */
export function walletKeys(vaultId: string, p: { tokens: string[]; agents: string[] }): xdr.LedgerKey[] {
  const address = (a: string) => Address.fromString(a).toScVal();
  const data = [
    ...p.tokens.map(address).flatMap((t) => [...[0, 1, 2].map((bucket) => dataKey("BucketBalance", xdr.ScVal.scvU32(bucket), t)), ...["TotalTracked", "TokenSymbol", "TokenDecimals"].map((n) => dataKey(n, t))]),
    ...p.agents.map(address).flatMap((a) => ["AgentPolicyKey", "DelegateSigner", "AgentLastTx", "AgentSpendWindow", "LeakRewardFor"].map((n) => dataKey(n, a))),
  ];
  return [new Contract(vaultId).getFootprint(), ...data.map((k) => persistentKey(vaultId, k))];
}

/** Accounts and a switch of single proofs. `/?view=check` reads the code each of them runs. */
function proofContracts(proofs: DeploymentInfo["proofs"]): Array<[string, string | undefined]> {
  const p = (proofs ?? {}) as unknown as {
    killSwitch?: { killSwitchId: string; openZeppelinAccount: { contractId: string } };
    stopCard?: { openZeppelinAccount: { contractId: string } };
    usdPolicy?: { account: string };
    existingAccount?: { account: string };
  };
  return [
    ["proof16Switch", p.killSwitch?.killSwitchId],
    ["proof16Account", p.killSwitch?.openZeppelinAccount.contractId],
    ["proof18Account", p.stopCard?.openZeppelinAccount.contractId],
    ["proof24Account", p.usdPolicy?.account],
    ["proof27Account", p.existingAccount?.account],
  ];
}

export function buildTtlTargets(deploy: DeploymentInfo): TtlTarget[] {
  const c = deploy.contracts;
  const out: TtlTarget[] = [];
  const instances: Array<[string, string | undefined]> = [
    ["priceGuard", c.priceGuardId],
    ["fleetManager", c.fleetManagerId],
    ["channel", c.channelId],
    ["vaultAlpha", c.treasuryVaults[0]],
    ["vaultBeta", c.treasuryVaults[1]],
    ["vaultGamma", c.treasuryVaults[2]],
    ["x402Vault", c.x402VaultId],
    ["redstoneAdapter", c.redstoneAdapterId],
    ["batch", c.batchId],
    ["stopCard", c.stopCardId],
    ["alarmDrill", deploy.alarmDrill?.stopCardId],
    ["alarmDrillVault", deploy.alarmDrill?.vaultId],
    ["alarmDrillSwitch", deploy.alarmDrill?.killSwitchId],
    ["chainlinkAdapter", c.chainlinkAdapterId],
    ["hiddenLimits", c.hiddenLimitsId],
    ["usdPolicy", c.usdPolicyId],
    ["smartAccountVerifier", c.smartAccountVerifierId],
    ...proofContracts(deploy.proofs),
  ];
  (c.fleetVaults ?? []).slice(c.treasuryVaults.length).forEach((id, i) => {
    instances.push([`fleetVault${c.treasuryVaults.length + i + 1}`, id]);
  });
  for (const [name, id] of instances) {
    if (id) out.push({ name, kind: "instance", ref: id, key: new Contract(id).getFootprint(), required: true });
  }
  for (const [name, hash] of Object.entries(deploy.wasmHashes)) {
    if (!/^[0-9a-f]{64}$/.test(hash)) continue;
    out.push({
      name: `${name} wasm`,
      kind: "code",
      ref: hash,
      key: xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") })),
      required: true,
    });
  }

  const vaultNames = ["vaultAlpha", "vaultBeta", "vaultGamma"];
  const xlm = Address.fromString(c.xlmSacId).toScVal();
  const usdc = c.usdcSacId ? Address.fromString(c.usdcSacId).toScVal() : null;
  const agent = deploy.sponsorPublicKey ? Address.fromString(deploy.sponsorPublicKey).toScVal() : null;
  // Separate CAP-71 delegated agent key (Proofs #12 and #13), when the deployment has one.
  const cap71Agent = deploy.agentPublicKey ? Address.fromString(deploy.agentPublicKey).toScVal() : null;
  const hostedAgent = deploy.hostedAgentPublicKey ? Address.fromString(deploy.hostedAgentPublicKey).toScVal() : null;
  const sampleId = nativeToScVal(4021n, { type: "u64" });
  const add = (name: string, contractId: string, key: xdr.ScVal) =>
    out.push({ name, kind: "data", ref: contractId, key: persistentKey(contractId, key), required: false });
  const funded: Array<[string, string]> = c.treasuryVaults.map((id, i) => [vaultNames[i] ?? `vault${i + 1}`, id]);
  if (c.x402VaultId) funded.push(["x402Vault", c.x402VaultId]);
  if (c.liveVaultId) funded.push(["liveVault", c.liveVaultId]);
  funded.forEach(([v, vaultId]) => {
    add(`${v} SubAccount #4021`, vaultId, dataKey("SubAccount", sampleId));
    for (const [symbol, token] of [["XLM", xlm], ["USDC", usdc]] as const) {
      if (!token) continue;
      ["ColdPq", "TaxReserve", "AgentHot"].forEach((bucket, i) => add(`${v} ${bucket} ${symbol}`, vaultId, dataKey("BucketBalance", xdr.ScVal.scvU32(i), token)));
      add(`${v} TotalTracked ${symbol}`, vaultId, dataKey("TotalTracked", token));
      add(`${v} SubAccountTotal #4021 ${symbol}`, vaultId, dataKey("SubAccountTotal", sampleId, token));
      add(`${v} TokenSymbol ${symbol}`, vaultId, dataKey("TokenSymbol", token));
      add(`${v} TokenDecimals ${symbol}`, vaultId, dataKey("TokenDecimals", token));
    }
    if (agent) {
      add(`${v} AgentPolicy`, vaultId, dataKey("AgentPolicyKey", agent));
      add(`${v} DelegateSigner`, vaultId, dataKey("DelegateSigner", agent));
      add(`${v} AgentLastTx`, vaultId, dataKey("AgentLastTx", agent));
    }
    if (cap71Agent) {
      add(`${v} CAP-71 agent AgentPolicy`, vaultId, dataKey("AgentPolicyKey", cap71Agent));
      add(`${v} CAP-71 agent DelegateSigner`, vaultId, dataKey("DelegateSigner", cap71Agent));
      add(`${v} CAP-71 agent AgentLastTx`, vaultId, dataKey("AgentLastTx", cap71Agent));
    }
    if (hostedAgent && vaultId === (c.liveVaultId ?? c.x402VaultId)) {
      add(`${v} hosted agent AgentPolicy`, vaultId, dataKey("AgentPolicyKey", hostedAgent));
      add(`${v} hosted agent DelegateSigner`, vaultId, dataKey("DelegateSigner", hostedAgent));
      add(`${v} hosted agent AgentLastTx`, vaultId, dataKey("AgentLastTx", hostedAgent));
      add(`${v} hosted agent AgentSpendWindow`, vaultId, dataKey("AgentSpendWindow", hostedAgent));
    }
    // Vault-level CAP-71 delegated-spend policy (agent = the vault itself).
    const self = Address.fromString(vaultId).toScVal();
    add(`${v} delegated-spend AgentPolicy`, vaultId, dataKey("AgentPolicyKey", self));
    add(`${v} delegated-spend AgentLastTx`, vaultId, dataKey("AgentLastTx", self));
  });
  (deploy.fleetAgents ?? []).forEach(({ vaultId, agent: own }, i) => {
    const v = `fleet agent ${i + 1}`;
    const key = Address.fromString(own).toScVal();
    for (const bucket of [0, 1, 2]) add(`${v} bucket ${bucket} XLM`, vaultId, dataKey("BucketBalance", xdr.ScVal.scvU32(bucket), xlm));
    add(`${v} TotalTracked XLM`, vaultId, dataKey("TotalTracked", xlm));
    add(`${v} SubAccountTotal #4021`, vaultId, dataKey("SubAccountTotal", sampleId, xlm));
    add(`${v} SubAccount #4021`, vaultId, dataKey("SubAccount", sampleId));
    add(`${v} TokenSymbol XLM`, vaultId, dataKey("TokenSymbol", xlm));
    add(`${v} TokenDecimals XLM`, vaultId, dataKey("TokenDecimals", xlm));
    for (const entry of ["AgentPolicyKey", "DelegateSigner", "AgentLastTx", "AgentSpendWindow"]) add(`${v} ${entry}`, vaultId, dataKey(entry, key));
  });
  if (c.channelId) {
    const channelId = BigInt(deploy.activeChannelId || "1");
    add(`channel #${channelId} state`, c.channelId, dataKey("Channel", nativeToScVal(channelId, { type: "u64" })));
    // Guardian-registered (pq_register_token) token symbols: open_channel and top_up need them to price the deposit.
    add("channel TokenSymbol XLM", c.channelId, dataKey("TokenSymbol", xlm));
    if (usdc) add("channel TokenSymbol USDC", c.channelId, dataKey("TokenSymbol", usdc));
  }
  if (c.fleetManagerId) {
    (c.fleetVaults ?? c.treasuryVaults).forEach((_, i) =>
      add(`fleetManager FleetVaultAt #${i}`, c.fleetManagerId, dataKey("FleetVaultAt", xdr.ScVal.scvU32(i)))
    );
    add("fleetManager FleetVaults registry (legacy)", c.fleetManagerId, dataKey("FleetVaults"));
  }
  return out;
}

export interface TtlStatus {
  status: string;
  latestLedger: number;
  /** Instance + WASM entries (all required) plus the persistent data entries that exist on-chain. */
  total: number;
  healthy: number;
  requiredEntries: number;
  requiredLive: number;
  dataCandidates: number;
  dataLive: number;
  floorLedgers: number;
  minRemainingLedgers: number | null;
  minRemainingDays: number | null;
  low: string[];
}

/** Summarizes live-until ledgers; `liveUntil[i]` is null when target `i` does not exist. */
export function summarizeTtl(targets: TtlTarget[], liveUntil: Array<number | null>, latestLedger: number): TtlStatus {
  const rows = targets.map((t, i) => ({ t, until: liveUntil[i] ?? null }));
  const required = rows.filter((r) => r.t.required);
  const counted = rows.filter((r) => r.t.required || r.until !== null);
  const remaining = counted.map((r) => ({ name: r.t.name, left: r.until === null ? -1 : r.until - latestLedger }));
  const healthy = remaining.filter((r) => r.left >= TTL_FLOOR_LEDGERS).length;
  const min = remaining.length ? Math.min(...remaining.map((r) => r.left)) : null;
  return {
    status: `${healthy}/${counted.length}`,
    latestLedger,
    total: counted.length,
    healthy,
    requiredEntries: required.length,
    requiredLive: required.filter((r) => r.until !== null).length,
    dataCandidates: rows.length - required.length,
    dataLive: rows.filter((r) => !r.t.required && r.until !== null).length,
    floorLedgers: TTL_FLOOR_LEDGERS,
    minRemainingLedgers: min,
    minRemainingDays: min === null ? null : Math.floor((min * 5) / 86_400 * 10) / 10,
    low: remaining.filter((r) => r.left < TTL_FLOOR_LEDGERS).map((r) => r.name),
  };
}

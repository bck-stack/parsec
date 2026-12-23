// Ledger keys whose TTL keeps the live Parsec Testnet deployment usable: every contract
// instance (all fleet vaults included), the WASM code entries, and the persistent data the demo relies on
// (vault buckets, sub-account totals, agent policies, active channel state, fleet registry).
// Shared by scripts/extend-ttl.mjs and scripts/verify-all.mjs.

/** `DataKey` variants are encoded as `ScVec[Symbol(name), ...args]` by `#[contracttype]`. */
function dataKey(StellarSdk, name, ...args) {
  const { xdr } = StellarSdk;
  return xdr.ScVal.scvVec([xdr.ScVal.scvSymbol(name), ...args]);
}

function persistentKey(StellarSdk, contractId, keyScVal) {
  const { Address, xdr } = StellarSdk;
  return xdr.LedgerKey.contractData(
    new xdr.LedgerKeyContractData({
      contract: Address.fromString(contractId).toScAddress(),
      key: keyScVal,
      durability: xdr.ContractDataDurability.fromName("persistent"),
    })
  );
}

export function keyId(key) {
  return Buffer.from(key.toXDR()).toString("base64");
}

/** The funded vaults with their data entries: Alpha, Beta, Gamma and the x402 vault. */
function fundedVaults(c) {
  const names = ["vaultAlpha", "vaultBeta", "vaultGamma"];
  const out = c.treasuryVaults.map((id, i) => [names[i] ?? `vault${i + 1}`, id]);
  if (c.x402VaultId) out.push(["x402Vault", c.x402VaultId]);
  return out;
}

/** Contract instances + WASM code entries (all must exist). */
export function buildInstanceAndCodeTargets(StellarSdk, deploy) {
  const { Contract, xdr } = StellarSdk;
  const c = deploy.contracts;
  const instances = [
    ["priceGuard", c.priceGuardId],
    ["fleetManager", c.fleetManagerId],
    ["channel", c.channelId],
    ["vaultAlpha", c.treasuryVaults[0]],
    ["vaultBeta", c.treasuryVaults[1]],
    ["vaultGamma", c.treasuryVaults[2]],
    ...(c.x402VaultId ? [["x402Vault", c.x402VaultId]] : []),
    ...(c.redstoneAdapterId ? [["redstoneAdapter", c.redstoneAdapterId]] : []),
    ...(c.fleetVaults ?? []).slice(c.treasuryVaults.length).map((id, i) => [`fleetVault${c.treasuryVaults.length + i + 1}`, id]),
  ].map(([name, id]) => {
    if (!id) throw new Error(`deployments/testnet.json is missing the ${name} contract ID`);
    return { name, kind: "instance", ref: id, key: new Contract(id).getFootprint(), required: true };
  });
  const codes = Object.entries(deploy.wasmHashes).map(([name, hash]) => {
    if (!/^[0-9a-f]{64}$/.test(hash)) throw new Error(`Invalid WASM hash for ${name}: ${hash}`);
    return {
      name: `${name} wasm`,
      kind: "code",
      ref: hash,
      key: xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(hash, "hex") })),
      required: true,
    };
  });
  return [...instances, ...codes];
}

/**
 * Candidate persistent data entries. Entries a contract never wrote (for example a policy on a
 * vault without an agent) do not exist on-chain; callers report and skip those. The price guard
 * keeps its oracle config in instance storage, so its instance entry already covers it.
 */
export function buildPersistentDataCandidates(StellarSdk, deploy) {
  const { Address, nativeToScVal, xdr } = StellarSdk;
  const c = deploy.contracts;
  const xlm = Address.fromString(c.xlmSacId).toScVal();
  const usdc = c.usdcSacId ? Address.fromString(c.usdcSacId).toScVal() : null;
  const agent = deploy.sponsorPublicKey ? Address.fromString(deploy.sponsorPublicKey).toScVal() : null;
  // Separate CAP-71 delegated agent key (Proofs #12 and #13), when the deployment has one.
  const cap71Agent = deploy.agentPublicKey ? Address.fromString(deploy.agentPublicKey).toScVal() : null;
  // Hosted live agent, registered on the x402 vault only.
  const hostedAgent = deploy.hostedAgentPublicKey ? Address.fromString(deploy.hostedAgentPublicKey).toScVal() : null;
  const sampleId = 4021n;
  const out = [];
  const add = (name, contractId, keyScVal) =>
    out.push({ name, kind: "data", ref: contractId, key: persistentKey(StellarSdk, contractId, keyScVal), required: false });

  fundedVaults(c).forEach(([v, vaultId]) => {
    add(`${v} ColdPq XLM`, vaultId, dataKey(StellarSdk, "BucketBalance", xdr.ScVal.scvU32(0), xlm));
    add(`${v} TaxReserve XLM`, vaultId, dataKey(StellarSdk, "BucketBalance", xdr.ScVal.scvU32(1), xlm));
    add(`${v} AgentHot XLM`, vaultId, dataKey(StellarSdk, "BucketBalance", xdr.ScVal.scvU32(2), xlm));
    add(`${v} TotalTracked XLM`, vaultId, dataKey(StellarSdk, "TotalTracked", xlm));
    add(`${v} SubAccountTotal #4021`, vaultId, dataKey(StellarSdk, "SubAccountTotal", nativeToScVal(sampleId, { type: "u64" }), xlm));
    add(`${v} SubAccount #4021`, vaultId, dataKey(StellarSdk, "SubAccount", nativeToScVal(sampleId, { type: "u64" })));
    add(`${v} TokenSymbol XLM`, vaultId, dataKey(StellarSdk, "TokenSymbol", xlm));
    if (usdc) add(`${v} TokenSymbol USDC`, vaultId, dataKey(StellarSdk, "TokenSymbol", usdc));
    if (agent) {
      add(`${v} AgentPolicy`, vaultId, dataKey(StellarSdk, "AgentPolicyKey", agent));
      add(`${v} DelegateSigner`, vaultId, dataKey(StellarSdk, "DelegateSigner", agent));
      add(`${v} AgentLastTx`, vaultId, dataKey(StellarSdk, "AgentLastTx", agent));
    }
    if (cap71Agent) {
      add(`${v} CAP-71 agent AgentPolicy`, vaultId, dataKey(StellarSdk, "AgentPolicyKey", cap71Agent));
      add(`${v} CAP-71 agent DelegateSigner`, vaultId, dataKey(StellarSdk, "DelegateSigner", cap71Agent));
      add(`${v} CAP-71 agent AgentLastTx`, vaultId, dataKey(StellarSdk, "AgentLastTx", cap71Agent));
    }
    if (hostedAgent && vaultId === c.x402VaultId) {
      add(`${v} hosted agent AgentPolicy`, vaultId, dataKey(StellarSdk, "AgentPolicyKey", hostedAgent));
      add(`${v} hosted agent DelegateSigner`, vaultId, dataKey(StellarSdk, "DelegateSigner", hostedAgent));
      add(`${v} hosted agent AgentLastTx`, vaultId, dataKey(StellarSdk, "AgentLastTx", hostedAgent));
    }
    // Vault-level CAP-71 delegated-spend policy (agent = the vault itself).
    const self = Address.fromString(vaultId).toScVal();
    add(`${v} delegated-spend AgentPolicy`, vaultId, dataKey(StellarSdk, "AgentPolicyKey", self));
    add(`${v} delegated-spend AgentLastTx`, vaultId, dataKey(StellarSdk, "AgentLastTx", self));
  });
  const channelId = BigInt(deploy.activeChannelId || "1");
  add(`channel #${channelId} state`, c.channelId, dataKey(StellarSdk, "Channel", nativeToScVal(channelId, { type: "u64" })));
  // Guardian-registered (pq_register_token) token symbols: open_channel and top_up need them to price the deposit.
  add("channel TokenSymbol XLM", c.channelId, dataKey(StellarSdk, "TokenSymbol", xlm));
  if (usdc) add("channel TokenSymbol USDC", c.channelId, dataKey(StellarSdk, "TokenSymbol", usdc));
  (c.fleetVaults ?? c.treasuryVaults).forEach((_, i) =>
    add(`fleetManager FleetVaultAt #${i}`, c.fleetManagerId, dataKey(StellarSdk, "FleetVaultAt", xdr.ScVal.scvU32(i)))
  );
  add("fleetManager FleetVaults registry (legacy)", c.fleetManagerId, dataKey(StellarSdk, "FleetVaults"));
  return out;
}

/** Reads live-until ledgers for many keys (chunked to stay under the RPC 200-key limit). */
export async function readLiveUntil(server, targets) {
  const byKey = new Map();
  let latest = 0;
  for (let i = 0; i < targets.length; i += 100) {
    const chunk = targets.slice(i, i + 100);
    const res = await server.getLedgerEntries(...chunk.map((t) => t.key));
    latest = Math.max(latest, res.latestLedger);
    for (const e of res.entries) byKey.set(keyId(e.key), e.liveUntilLedgerSeq ?? null);
  }
  return { latest, ttl: targets.map((t) => byKey.get(keyId(t.key)) ?? null) };
}

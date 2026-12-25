import { hexToBytes, hiddenLimitsRoot, loadPqSigning } from "@parsec/sdk/browser";
import { ALG, type OwnVault, type Owner, type SwitchView, hiddenLimitsOf, inspect, run, update, viewOf } from "./ownVault.js";
import { cardHash, readCard } from "./stopCard.js";

interface KeyFile {
  algorithm: string;
  guardianSeedHex: string;
  guardianPkHashHex: string;
  killSwitch: string;
  stopCardSecretHex?: string;
  wallets: Array<Pick<OwnVault, "contractId" | "agent" | "payees" | "perTxUsd" | "dailyUsd" | "ownAgentSecret" | "job" | "hidden"> & { nextPqNonce: number }>;
}

/** The owner key and what it owns, as a file. `recovery/parsec-recovery.html` signs with the same seed, offline. */
export function keyFileOf(owner: Owner): KeyFile {
  return {
    algorithm: ALG,
    guardianSeedHex: owner.seedHex,
    guardianPkHashHex: owner.pkHashHex,
    killSwitch: owner.killSwitch.contractId,
    ...(owner.cardSecretHex ? { stopCardSecretHex: owner.cardSecretHex } : {}),
    wallets: owner.vaults.map(({ contractId, agent, payees, perTxUsd, dailyUsd, ownAgentSecret, job, hidden, nonce }) => ({
      ...{ contractId, agent, payees, perTxUsd, dailyUsd, ownAgentSecret, job },
      ...(hidden ? { hidden } : {}),
      nextPqNonce: Number(nonce),
    })),
  };
}

export const keyText = (owner: Owner): string => JSON.stringify(keyFileOf(owner), null, 2);

export function downloadKey(owner: Owner) {
  const url = URL.createObjectURL(new Blob([keyText(owner)], { type: "application/json" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = "parsec-owner-key.json";
  a.click();
  URL.revokeObjectURL(url);
}

/** Brings the wallets of a downloaded key file back. Only wallets that this key really owns are taken. */
export function restoreKey(text: string) {
  return run("restore", async () => {
    let file: KeyFile;
    try {
      file = JSON.parse(text) as KeyFile;
    } catch {
      throw new Error("That is not a Parsec key file");
    }
    if (!/^[0-9a-f]{64}$/i.test(file?.guardianSeedHex ?? "") || !Array.isArray(file.wallets) || !file.killSwitch) throw new Error("That is not a Parsec key file");
    const { generatePqKeypair } = await loadPqSigning();
    const { pkHashHex } = generatePqKeypair(ALG, hexToBytes(file.guardianSeedHex));
    let killSwitch: SwitchView = { contractId: file.killSwitch, nonce: "0", frozen: false };
    const vaults: OwnVault[] = [];
    for (const w of file.wallets) {
      const seen = await inspect(w.contractId, w.agent);
      if (seen?.guardianPkHashHex !== pkHashHex || !seen.policy) continue;
      const rootHex = seen.policy.hiddenRootHex;
      const hidden = rootHex && w.hidden?.rootHex === rootHex && hiddenLimitsRoot(hiddenLimitsOf(w)) === rootHex ? w.hidden : null;
      if (seen.killSwitch?.contractId === killSwitch.contractId) killSwitch = viewOf(seen.killSwitch);
      vaults.push({
        contractId: w.contractId,
        agent: w.agent,
        ...(w.ownAgentSecret ? { ownAgentSecret: w.ownAgentSecret } : {}),
        ...(w.job ? { job: w.job } : {}),
        payees: w.payees?.length ? w.payees : (seen.policy.allowlist ?? []),
        // Hidden limits are only in the file. They count when the ledger still holds the number made from them.
        ...(hidden ? { hidden, perTxUsd: w.perTxUsd, dailyUsd: w.dailyUsd } : { perTxUsd: seen.policy.perTxUsd, dailyUsd: seen.policy.dailyUsd }),
        nonce: seen.pqNonce ?? "0",
        frozen: Boolean(seen.frozen),
        buckets: seen.buckets,
        usdcBuckets: seen.usdcBuckets ?? null,
      });
    }
    // A card replaced after the file was saved is worth nothing.
    const secret = file.stopCardSecretHex ?? "";
    const card = /^[0-9a-f]{64}$/i.test(secret) ? await readCard(killSwitch.contractId).catch(() => null) : null;
    const cardIsCurrent = Boolean(card?.card && !card.card.stoppedAt && card.card.hashHex === cardHash(secret));
    if (vaults.length === 0) throw new Error("No wallet on Stellar Testnet belongs to this key");
    update({ owner: { seedHex: file.guardianSeedHex.toLowerCase(), pkHashHex, killSwitch, ...(cardIsCurrent ? { cardSecretHex: file.stopCardSecretHex } : {}), vaults, selected: vaults[0]!.contractId, log: [] } });
  });
}

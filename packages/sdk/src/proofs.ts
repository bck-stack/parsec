/** The recorded proofs by their key in `deployments/testnet.json`, in the order of their numbers, each with the function its transaction calls. */
export const PROOFS: ReadonlyArray<readonly [key: string, fn: string]> = [
  ["depositMuxed", "deposit_muxed"],
  ["setAgentPolicy", "pq_set_agent_policy"],
  ["agentSpend", "agent_spend"],
  ["openChannel", "open_channel"],
  ["settleVoucher", "settle_voucher"],
  ["reconcile", "reconcile_direct_muxed_deposit"],
  ["pqWithdraw", "pq_withdraw"],
  ["pqWithdrawRecoveryCli", "pq_withdraw"],
  ["activateFleetLockdown", "activate_fleet_lockdown"],
  ["restoreFleetNormal", "restore_fleet_normal"],
  ["customAccountCheckAuth", "__check_auth"],
  ["delegatedAgentSpend", "agent_spend"],
  ["delegatedSacTransfer", "transfer"],
  ["x402AgentPayment", "transfer"],
  ["fleetAgentsFreeze", "activate_fleet_lockdown"],
  ["killSwitch", "pq_freeze_all"],
  ["outsideSellers", "transfer"],
  ["stopCard", "stop"],
  ["sharedCap", "pq_set_shared_cap"],
  ["helper", "set_helper"],
  ["leakedKey", "report_leaked_key"],
  ["hiddenLimits", "show"],
  ["alarmDrill", "raise_alarm"],
  ["usdPolicy", "swap_exact_tokens_for_tokens"],
  ["threeWallets", "run"],
  ["fleetKeyRotated", "pq_rotate_guardian"],
  ["existingAccount", "run"],
];

export interface NumberedProof<P> {
  number: number;
  key: string;
  fn: string;
  /** Its label without the number. */
  label: string;
  proof: P;
}

/** The proofs of a deployment with their numbers. A key that is not in {@link PROOFS} comes last. */
export function numberedProofs<P extends { label: string }>(proofs: Record<string, P | undefined>): NumberedProof<P>[] {
  const known = new Set(PROOFS.map(([key]) => key));
  const unknown = Object.keys(proofs)
    .filter((key) => !known.has(key))
    .map((key) => [key, key] as const);
  return [...PROOFS, ...unknown].flatMap(([key, fn], i) => {
    const proof = proofs[key];
    return proof ? [{ number: i + 1, key, fn, label: proof.label.replace(/^Proof #\d+: /, ""), proof }] : [];
  });
}

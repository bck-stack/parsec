# Parsec Engineering & Security Audit Report

## Scope
Internal engineering review of all five deployable Soroban contracts (`parsec-price-guard`, `parsec-treasury`, `parsec-lockdown-wasm`, `parsec-channel`, `parsec-fleet-manager`) and the shared `parsec-types` crate built on `soroban-sdk 30.1.0` (Stellar Protocol 30).

## Verified Contract Artifacts
| Contract | Optimized WASM Size |
|---|---|
| `parsec_price_guard.wasm` | 10,354 bytes |
| `parsec_treasury.wasm` | 25,857 bytes |
| `parsec_lockdown_wasm.wasm` | 12,815 bytes |
| `parsec_channel.wasm` | 15,133 bytes |
| `parsec_fleet_manager.wasm` | 11,243 bytes |

## Edge Cases Audited & Verified
1. **Integer Overflow & Rounding Dust (`parsec-types`, `parsec-price-guard`, `parsec-treasury`):**
   - `SplitRule::partition` enforces `cold_bps + reserve_bps + hot_bps == 10_000` and computes `hot = amount - cold - reserve` using checked `i128` arithmetic so zero stroops are lost to rounding dust.
   - `parsec-price-guard` uses checked `i128` arithmetic for decimal normalization and `convert_to_usd_e7`, rejecting `i128::MAX` overflow with `GuardError::ArithmeticOverflow`.
2. **CAP-84 `MuxedAddress` Storage Key Restriction (`parsec-treasury`, `parsec-channel`):**
   - Soroban host rejects `MuxedAddress` as a contract storage key (`DataKey`). Both `parsec-treasury` and `parsec-channel` extract `muxed_id: u64` and `Address` separately for all `DataKey` entries.
3. **CAP-87 Rent Optimization & Cryptographic Agility (`parsec-types`, `parsec-treasury`):**
   - Persistent storage holds only 36-byte `PqKeyCommitment { param_set, pk_hash }` instead of 1,312 to 2,592-byte raw ML-DSA public keys.
   - `verify_pq_commitment_and_sig` checks exact key/signature byte lengths and `sha256(public_key) == pk_hash` before invoking `env.crypto().ml_dsa_*_verify` with context `b"parsec/v1"`.
4. **Nonce Replay & Cross-Domain Replay (`parsec-types`, `parsec-treasury`, `parsec-fleet-manager`, `parsec-channel`):**
   - `build_pq_action_message` binds `b"parsec/v1"`, `env.ledger().network_id()`, `contract_id.to_xdr()`, `action_tag`, monotonic `nonce`, and `payload_hash`.
5. **Oracle Staleness, Future Skew & Divergence (`parsec-price-guard`):**
   - Rejects `None`, `price <= 0`, `timestamp > now + 60`, `now - timestamp > max_staleness_secs`, and `(max - min) * 10_000 / median > max_deviation_bps`.
   - Stablecoins (e.g., `USDC`) are priced through the oracle rather than hardcoded to `$1.00`, catching depeg events.
6. **CAP-85 Silent-Upgrade Blind Spot & Sovereign Exit (`parsec-fleet-manager`, `parsec-treasury`, `parsec-lockdown-wasm`):**
   - `parsec-fleet-manager` emits explicit `FleetUpgradeProposed`, `FleetUpgradeExecuted`, `FleetLockdownActivated`, and `FleetLockdownRestored` events.
   - Normal upgrades enforce `timelock_secs`; emergency lockdown switches the `ExternalRef` in 1 block only to the pre-registered `lockdown_wasm_hash`.
   - `parsec-lockdown-wasm` preserves the exact `DataKey` layout, blocks all classical/agent calls, and keeps `pq_withdraw` and `pq_detach_from_fleet` operational.
7. **Permissionless Reconciliation Cannot Inflate `AgentHot` (`parsec-treasury`):**
   - Finding: `reconcile_direct_muxed_deposit` is permissionless (anyone may sweep untracked SAC balance into bucket accounting). It previously applied the target sub-account's custom `SubAccount(muxed_id)` split rule, so an unauthenticated caller could attribute untracked funds to a sub-account with a high `hot_bps` rule and grow the agent-accessible `AgentHot` bucket beyond the vault's default policy.
   - Fix: `apply_waterfall_credit` takes a `use_default_split_only: bool` flag. `deposit_muxed` passes `false` (the depositor's `require_auth()` explicitly chose the sub-account, so custom rules apply). `reconcile_direct_muxed_deposit` passes `true` and always applies the conservative `DefaultSplit` (70/20/10), while still crediting `SubAccountTotal(muxed_id, token)`.
   - Test: `test_reconcile_enforces_default_split_even_with_custom_100_percent_hot_subaccount` registers a 100%-hot sub-account, reconciles a direct transfer to it, and asserts a 70/20/10 split; a follow-up authenticated `deposit_muxed` still honors the custom rule.
8. **Off-Chain Parity & Relay Correctness (`packages/sdk`, `recovery`, `apps/api`):**
   - The offline signer serialized `pq_withdraw` addresses with `toScAddress().toXDR()` (missing the 4-byte `ScValType` tag) and the `#[repr(u32)]` `Bucket` as a symbol vector, so every offline signature would have failed with `PqAuthFailed`. Both `@parsec/sdk` (`buildPqWithdrawPayloadHash`) and `recovery/src/payload.ts` now emit `ScVal::Address` XDR and `ScVal::U32(bucket)`; a Vitest suite checks byte-for-byte parity, and a live Testnet `pq_withdraw` was signed by the recovery code path and submitted with its exact `stellar contract invoke --bucket 0` command.
   - `extractCpuInstructions` returned `0` on Protocol 30 RPC responses; it now reads `SorobanTransactionData.resources.instructions` (measured `3,952,671` for `activate_fleet_lockdown`).
   - The MPP stream cursor now resumes from on-chain `last_seq` / `settled_amount`, preventing `ChannelError::InvalidSequence` after restarts; metering uses the live Reflector price; each `settle_voucher` is followed by `reconcile_direct_muxed_deposit` so settled funds enter the 70/20/10 buckets.
9. **Protocol 30 Preview Finding: `CAP-85 ExternalRef` + `CustomAccount::__check_auth` (`scripts/prove-custom-account-auth.mjs`):**
   - Finding: Simulating an unsigned transaction in Soroban RPC **recording mode** where the authorizing account is a `CAP-85 ExternalRef` contract (`Vault Alpha`) triggers `HostError: Error(Context, InternalError)` (`host.0.storage.try_borrow_mut failed`) during auth recording finalization, even though the underlying SAC call succeeds.
   - Workaround & Live Proof: Constructing the `SorobanAuthorizationEntry` explicitly and signing it with `authorizeEntry` + `{ signatureScVal }` (enforcing mode, invoking `ParsecTreasury::__check_auth` -> `ml_dsa_65_verify`) succeeds cleanly on Stellar Protocol 30 Testnet (`ae9318c4777b715eef7b6a3a4c06f5948df8d057230d25c48991d2cf8af62154`, `3,971,434` enforcing CPU instructions, `22 ms` client signing).
10. **Tooling & Static Analysis:**
   - `cargo fmt --all -- --check`: 0 diffs.
   - `cargo clippy --workspace --all-targets -- -D warnings`: 0 warnings.
   - `cargo test`: 114 Rust tests passing.

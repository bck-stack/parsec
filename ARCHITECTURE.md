# Parsec Architecture

Parsec is a post-quantum autonomous treasury, CAP-84 `W...` omnibus sub-account clearinghouse, and policy-bound per-token `MPP` streaming rail built natively on Stellar Protocol 30 ("Bell").

```mermaid
flowchart LR
    Agent["AI Agent / MCP / CLI"] -->|"HTTP 402 + Ed25519 Vouchers (0 gas/token)"| API["MPP Streaming API"]
    API -->|"1 Tx Settle"| Channel["parsec-channel"]
    Channel -->|"CAP-84 W... Muxed Transfer"| Treasury["parsec-treasury"]
    Channel -->|"USD Cap Check"| Guard["parsec-price-guard"]
    Guard -->|"SEP-40 Median + Spread"| Reflector["Reflector Oracle"]
    Treasury -->|"70% Cold / 20% Tax / 10% Hot"| Buckets["Partitioned Buckets"]
    Agent -->|"CAP-71 delegate_auth"| Treasury
    Guardian["ML-DSA-65 Guardian (Browser / Offline HTML)"] -->|"CAP-87 + CAP-85 O(1) Swap"| Fleet["parsec-fleet-manager"]
    Fleet -->|"ExternalRef Tag"| Treasury
    Fleet -->|"1-Block Lockdown"| Lockdown["parsec-lockdown-wasm"]
```

## 1. CAP-87 Post-Quantum Custody (`parsec-types`)
- **Rent-Optimized Key Commitments:** Instead of storing raw 1,312-byte (`ML-DSA-44`), 1,952-byte (`ML-DSA-65`), or 2,592-byte (`ML-DSA-87`) public keys in Soroban persistent storage, Parsec stores a 36-byte `PqKeyCommitment { param_set, pk_hash }` where `pk_hash = sha256(public_key)`.
- **Cryptographic Agility:** `pq_rotate_guardian` allows seamless rotation across NIST FIPS 204 parameter sets (e.g., `ML-DSA-65` to `ML-DSA-87`).
- **Domain Separation & Replay Protection:** Every guardian action hashes `b"parsec/v1" || network_id || contract_id_xdr || action_tag || nonce_be || payload_hash` and requires a strictly monotonic `pq_nonce`.
- **Two-Pass Soroban Simulation:** Because Protocol 30's first `simulateTransaction` runs in recording mode without executing `__check_auth`, `@parsec/sdk` attaches the signed auth entry and runs a second enforcing simulation to meter `~2.7M` CPU instructions for `ml_dsa_65_verify`.

## 2. CAP-84 `W...` Omnibus Sub-Accounts & Auto-Waterfall (`parsec-treasury`)
- One deployed `parsec-treasury` contract serves unlimited `W...` customer, invoice, and agent sub-accounts (`C...` + 64-bit `muxed_id`).
- **Storage Rule:** `MuxedAddress` is never used as a Soroban `DataKey`; `muxed_id: u64` and `Address` are stored separately.
- **Zero-Dust Partitioning:** Every `deposit_muxed` or `reconcile_direct_muxed_deposit` partitions tokens into `ColdPq` (70%), `TaxReserve` (20%, time-locked until `tax_unlock_timestamp`), and `AgentHot` (10%, with `hot = amount - cold - reserve`).
- **Split Rule Scope:** Guardian-registered custom `SubAccount` split rules apply only to authenticated `deposit_muxed`. The permissionless `reconcile_direct_muxed_deposit` sweep always uses the vault's `DefaultSplit`, so it cannot be used to inflate `AgentHot`.

## 3. CAP-71 Auth Delegation & SEP-40 Price Guard (`parsec-price-guard`)
- **Dual-Path `__check_auth`:** `Some(PqSignaturePayload)` verifies ML-DSA against the guardian commitment in all states (including lockdown). `None` inspects `env.custom_account().get_delegated_signers()` and delegates only if the vault is unlocked and every delegate holds an active, non-revoked, non-expired `AgentPolicy`.
- **Multi-Oracle Median Guard:** `parsec-price-guard` queries all registered SEP-40 oracles, rejects missing, non-positive, future-skewed (> 60s), or stale feeds, normalizes to `10^7` (`USD_E7`), computes the median, and rejects feeds whose `(max - min) / median` exceeds `max_deviation_bps`.

## 4. CAP-85 Transparent Atomic Fleet Lockdown (`parsec-fleet-manager`, `parsec-lockdown-wasm`)
- **Mitigating Silent Upgrades:** `env.executable_refs().set(...)` emits no event on child contracts. `parsec-fleet-manager` closes this blind spot by requiring ML-DSA authorization, a timelock (`timelock_secs`), and explicit `FleetUpgradeProposed` / `FleetUpgradeExecuted` events for normal upgrades.
- **1-Block Q-Day Freeze:** `activate_fleet_lockdown` bypasses the timelock only to switch the shared `ExternalRef` to a pre-registered, immutable `parsec_lockdown_wasm` hash, atomically halting all classical/agent operations across every fleet vault while keeping `pq_withdraw` and `pq_detach_from_fleet` operational.

## 5. Policy-Bound `MPP` Streaming Channels (`parsec-channel`)
- Off-chain Ed25519 vouchers bind `parsec:mpp:v1 || network_id || contract_id_xdr || channel_id_be || cumulative_amount_be || seq_be` at zero gas per token.
- On-chain `settle_voucher` verifies the monotonic sequence, checks the cumulative USD cap against `parsec-price-guard`, routes the delta to `recipient_muxed` (`W...`), and supports instant `pq_freeze_and_reclaim` via ML-DSA.
- The API relay follows every `settle_voucher` with `reconcile_direct_muxed_deposit(muxed_id, token, delta, settle_tx_hash)` so the settled delta enters the vault's 70/20/10 buckets, and resumes the voucher cursor from the channel's on-chain `last_seq` / `settled_amount` so restarts never reuse a sequence number. Per-token USD metering uses the live Reflector XLM/USD price from `parsec-price-guard`.

## 6. Single-Process Hosting (`apps/api`)
- When `apps/web/dist/index.html` exists, `apps/api` serves the Mission Control UI as static files with SPA fallback for non-`/api/*` routes, so one process (and the root `Dockerfile`) exposes the UI, the JSON API, and the offline recovery download from a single URL.

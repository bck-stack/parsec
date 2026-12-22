# Parsec Security Model & Scope Limits

## Threat Model & Mitigations

| Threat | Mitigation |
|---|---|
| **Quantum key recovery (CRQC) against Ed25519** | Sovereign custody (`ColdPq`, `TaxReserve`, fleet governance, channel freeze) is gated by NIST FIPS 204 `ML-DSA-44/65/87` (`CAP-87`) with `b"parsec/v1"` domain context. |
| **Compromised or prompt-injected AI agent** | Agents only access `AgentHot` (10% buffer) under `AgentPolicy`: non-empty `allowlist`, `per_tx_usd_cap_e7`, `daily_usd_cap_e7` (UTC day reset), `min_interval_secs` velocity limit, and `expires_at`. |
| **Oracle manipulation / stale feed** | `parsec-price-guard` enforces `min_quorum`, `max_staleness_secs`, 60s future-skew bound, and `max_deviation_bps` spread check across SEP-40 oracles. |
| **CAP-85 silent-upgrade blind spot** | Normal `ExternalRef` upgrades require ML-DSA authorization, emit `FleetUpgradeProposed`, and wait `timelock_secs`. Individual vaults can opt out anytime via `pq_detach_from_fleet`. |
| **Leaked Ed25519 MPP commitment key** | Guardian calls `pq_freeze_and_reclaim` with ML-DSA to permanently freeze the channel and reclaim remaining funds before a rogue voucher settles. |
| **Permissionless reconcile used to inflate `AgentHot`** | `reconcile_direct_muxed_deposit` always applies the vault-wide `DefaultSplit` (70/20/10) and ignores custom `SubAccount` split rules, so an unauthenticated caller cannot route untracked funds through a high-`hot_bps` sub-account. Custom rules apply only to `deposit_muxed`, where the depositor's `require_auth()` chose the sub-account (defense in depth). |
| **Cross-network / cross-contract replay** | All PQ action messages bind `env.ledger().network_id()`, `contract_id`, `action_tag`, and strictly monotonic `pq_nonce`. |
| **Web UI unavailability** | `recovery/parsec-recovery.html` is a self-contained zero-CDN offline HTML signer that works via `file://`. |

## Explicit Scope & Limitations
1. **Stage-1 Fee-Payer Envelope:** Stellar transactions require a classical Ed25519 `G...` source/fee-payer account at the outer transaction envelope layer. Post-quantum ML-DSA enforcement occurs inside Soroban `__check_auth` and contract entry points.
2. **Testnet Sponsor Relay:** `apps/api` uses a Testnet-only sponsor account (`PARSEC_FEE_PAYER_SECRET`) so judges can test all flows walletlessly without installing a wallet extension. Never fund or reuse this key on Mainnet. When hosting the single-process build (`Dockerfile`), supply the sponsor secret and MPP voucher seed only as runtime environment variables; `.dockerignore` excludes `.env`.
3. **Hackathon Status:** These contracts were built and verified for Stellar Hacks: Full Orbit on Stellar Testnet and have not undergone a formal third-party security audit.

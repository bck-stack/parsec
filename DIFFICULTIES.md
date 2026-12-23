# Engineering Difficulties

Problems we hit while building and running Parsec on Stellar Testnet (protocol 30), what caused them, and what we did. Every number below comes from a live Testnet run recorded in `deployments/testnet.json`, `README.md`, or the script output named in each section.

## 1. Protocol 30 host bug: CAP-85 `ExternalRef` + `CustomAccount` in recording mode

**Symptom.** Simulating any call that Vault Alpha (a CAP-85 `ExternalRef` contract that implements `CustomAccount::__check_auth`) must authorize fails during RPC simulation:

```
HostError: Error(Context, InternalError)
host.0.storage.try_borrow_mut failed
```

The failure happens in recording mode, which is the default `simulateTransaction` path that discovers auth entries. The contract code is not involved: the same call never reaches `__check_auth`. It looks like the host already holds a storage borrow while it resolves the `ExternalRef` executable for the custom account, then tries to borrow storage mutably again to record auth.

**Workaround.** `scripts/prove-custom-account-auth.mjs` skips recording mode. It builds the `SorobanAuthorizationEntry` for Vault Alpha by hand, signs the sha256 of its preimage with ML-DSA-65 through `authorizeEntry` from `@parsec/sdk` (which places the result in the entry as the `signatureScVal` that `__check_auth` expects), and then simulates in enforcing mode with that entry attached. Enforcing mode executes `ParsecTreasury::__check_auth` correctly.

**Result.** Transaction `39b3030af12cbb42b21166d0dc92b606d0db8d79d697e7501ead43530599bffe` is `SUCCESS` on Testnet, metered at `4,033,442` CPU instructions, with a `37 ms` client-side ML-DSA-65 signature. `POST /api/demo/verify-p30-auth` re-checks both halves live on every call: recording mode still fails with `try_borrow_mut`, and enforcing mode passes where `PARSEC_VAULT_GUARDIAN_SEED_HEX` is configured locally. It spends 0 XLM and submits nothing.

## 2. Two-pass simulation is mandatory for ML-DSA auth

**Symptom.** Transactions assembled from a single simulation failed on submit with `INVOKE_HOST_FUNCTION_RESOURCE_LIMIT_EXCEEDED`.

**Cause.** Recording-mode simulation does not run `__check_auth`, because there is no signature yet. The CPU cost of `ml_dsa_65_verify` (about 2.7M instructions on its own) is therefore missing from the resource estimate, and the ledger rejects a transaction that then does far more work than it declared.

**Fix.** `ParsecRpcClient.simulateTwoPass` in `packages/sdk/src/stellar.ts` runs pass 1 to collect the auth entries, signs and attaches them, then runs pass 2 so the simulation meters the real verification cost. The transaction is assembled from pass 2. The live ML-DSA-65 numbers are `3,959,145` CPU for `activate_fleet_lockdown` and `4,033,442` for `__check_auth`, about 4.8 to 4.9 times a roughly 820k Ed25519 baseline and about 4% of the 100M per-transaction budget.

## 3. Post-quantum keys are large, so we store commitments

Raw ML-DSA public keys are 1,312 B (ML-DSA-44), 1,952 B (ML-DSA-65) and 2,592 B (ML-DSA-87). Contract storage rent grows with entry size, so keeping a raw key per vault and per policy would be expensive.

Vaults store a 36-byte `PqKeyCommitment` instead: a `param_set` tag plus the 32-byte `sha256(public_key)`. The caller supplies the full public key with each signed action, and the contract checks its hash against the commitment before it calls `env.crypto().ml_dsa_*_verify`. Storage drops by 97.3% (44), 98.2% (65) and 98.6% (87). Tab 3 of Mission Control shows the same table and benchmarks real signing in the browser.

## 4. CAP-84 `MuxedAddress` cannot be a storage key, and reconcile must use the default split

**Storage keys.** The Soroban host rejects `MuxedAddress` as a contract storage key. Every `DataKey` in `parsec-treasury` and `parsec-channel` therefore stores the base `Address` and the `muxed_id: u64` separately, for example `SubAccountTotal(u64, Address)`.

**Reconcile invariant.** A direct SAC transfer to a `W...` address bypasses `deposit_muxed`, so `reconcile_direct_muxed_deposit` sweeps the untracked balance into bucket accounting. An earlier version was permissionless and applied the target sub-account's custom split rule, which could have inflated `AgentHot` or allowed misattribution of untracked balances. Reconcile now requires authorization from the guardian-registered `Reconciler` (`pq_set_reconciler`) and always applies the vault-wide `DefaultSplit` (70/20/10). Custom rules apply only to `deposit_muxed`, where the depositor's `require_auth()` chose the sub-account. The Rust tests `test_reconcile_enforces_default_split_even_with_custom_100_percent_hot_subaccount` and `test_reconcile_requires_guardian_registered_reconciler` cover this.

## 5. Testnet rent for WASM code is expensive, and fees are capped per transaction

**Symptom.** One week after deployment, every instance and WASM entry had only about 115,600 to 117,600 ledgers (about 6.7 days) left.

**Cause.** On protocol 30 Testnet, rent for WASM code costs about 0.022 to 0.042 XLM per ledger per WASM. Extending the 25,857-byte treasury WASM to about 31 days was estimated at 17,730 XLM. A transaction fee is a `uint32` in stroops, so one transaction can pay at most about 429 XLM.

**Fix.** `scripts/extend-ttl.mjs` (`pnpm extend:ttl`) probes the full extension, and when the fee would exceed the cap it extends in fee-capped slices of about 388 XLM. It funds itself through Friendbot account merges into the `parsec-dev` sponsor. The first run took 157 `ExtendFootprintTTL` transactions and about 49,500 Testnet XLM for the 6 instances and 5 WASM codes.

**Persistent data has its own TTL.** Extending instances and code does not extend persistent entries. The Vault Alpha buckets, its sub-account total, its agent policy, channel #1 and the fleet vault registry still had about 117,000 ledgers left. The script now also probes these keys, reports keys that were never written (the Beta and Gamma vaults hold no balances), and extends the 10 live data entries. That run took 10 transactions and about 312 XLM of rent. All 21 tracked entries now have about 539,500 ledgers (31.2 days) left. The script ends by topping the sponsor up to at least 5,000 XLM, so the hosted demo keeps a budget for settlements. Per-transaction replay markers (`ReconciledTx`) are not tracked: they are unbounded and only matter while a duplicate reconcile could still be submitted.

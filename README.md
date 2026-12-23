# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

**An on-chain treasury firewall for AI agents on Stellar Protocol 30: USD spend limits enforced inside the smart account, a 1-ledger post-quantum fleet kill switch, and a documented Protocol 30 host bug with live control experiments.**

Parsec is a post-quantum (ML-DSA) treasury built natively on Stellar Protocol 30 ("Bell"). Every deposit is split 70/20/10 into a Cold PQ vault, a Time-Locked Reserve and an Agent Hot wallet, and an AI agent can only ever spend from Agent Hot, within a guardian-signed USD policy, whether it calls the vault or pays straight from it as a CAP-71 smart account. Parsec also ships a Stellar-native HTTP 402 voucher channel inspired by MPP; that channel is not wire-compatible with `@stellar/mpp`.

**Development timeline:** Built locally before the initial commit; later commits are internal review and hardening rounds.

## Live Links

| What | Link |
|---|---|
| Live App (Mission Control) | https://parsec-treasury.onrender.com |
| Live Stats & SHA-256 Heartbeat | https://parsec-treasury.onrender.com/?view=stats |
| Remote MCP Endpoint (Streamable HTTP) | https://parsec-treasury.onrender.com/mcp |
| Agent Discovery | [`/llms.txt`](https://parsec-treasury.onrender.com/llms.txt), [`/skill.md`](https://parsec-treasury.onrender.com/skill.md), [`/.well-known/parsec.json`](https://parsec-treasury.onrender.com/.well-known/parsec.json) |
| Telegram Bot (optional integration) | [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot) |

Everything runs against live Stellar Testnet contracts (unaudited, Testnet only). The served discovery documents use the live `https://` origin; local examples below use `http://127.0.0.1:8787`.

## The Four Core Pieces

### 1. AI Agent Treasury Firewall
- Every `deposit_muxed` into a CAP-84 `W...` sub-account is partitioned on-chain: `ColdPq` 70%, Time-Locked Reserve 20% (`Bucket::TaxReserve`, locked until `tax_unlock_timestamp`), `AgentHot` 10%.
- **Accounting scope:** the 70/20/10 balances (`BucketBalance(Bucket, Address)`, keyed by bucket and token) are vault-wide, so every `W...` sub-account of a vault shares the same `ColdPq`, Time-Locked Reserve and `AgentHot` buckets. `SubAccountTotal(muxed_id, token)` tracks the cumulative deposits credited to each `W...` sub-account ID, which attributes deposits to customers, invoices or agents without deploying per-customer contracts. This is deposit attribution, not per-tenant bucket isolation; tenants that need separate balances need separate vaults.
- An agent key is bounded by its guardian-signed `AgentPolicy`: a per-transaction USD cap, a daily USD cap (UTC day), a cooldown (`min_interval_secs`), a recipient allowlist and an expiry, all priced through `parsec-price-guard` (Reflector SEP-40 median, staleness and divergence checks).
- **A leaked agent key is bounded, not unlimited:** each payment must fit the per-tx cap ($1.00 on Vault Alpha), all payments together must fit the daily cap ($5.00 per day), payments must respect the cooldown, every recipient must be on the allowlist (the sponsor account only), and no payment can ever take more than the `AgentHot` bucket holds (10% of deposits). `ColdPq` and the Time-Locked Reserve are reachable only with the ML-DSA vault custody guardian.

### 2. CAP-71 Smart-Account Spend Limits (including direct `SAC.transfer`)
- `ParsecTreasury::__check_auth` is a CAP-71 custom account. With an ML-DSA guardian signature it authorizes anything. With no signature it takes the delegated path: every signing delegate must be registered, unrevoked, unexpired, allowlist every recipient, and fit its own per-tx cap, daily cap and cooldown (`AgentDailySpend(delegate, day)`).
- The delegated path accepts exactly two context shapes: `Vault.agent_spend(agent = vault, ...)`, and a **bounded direct `transfer(from = vault, to, amount)` on a guardian-registered SAC** (`DataKey::TokenSymbol(token)`, exactly 3 arguments, `amount > 0`, `to` as `Address` or `MuxedAddress`). This bounded direct `SAC.transfer` in `__check_auth` matches the authorization shape that x402 and `@stellar/mpp` smart-account clients use when they pay straight from a smart account. It has **not** been integration-tested against the `@x402/stellar` or `@stellar/mpp` client packages yet. On the `ExternalRef` vaults deployed today, standard clients that rely on recording-mode simulation hit the Protocol 30 host bug in Section 4, whereas the same WASM deployed as a normal `Wasm` executable records fine (Control A).
- **Firewall invariant:** for a direct `SAC.transfer`, `__check_auth` itself debits `AgentHot` and `TotalTracked` before the token contract moves the funds, and fails with `InsufficientBucketBalance` (#15) when `AgentHot` is short. `ColdPq` and the Time-Locked Reserve stay untouchable through this path too. `agent_spend` contexts are not debited in `__check_auth` (no double debit).
- `approve`, `transfer_from`, `burn`, transfers from any other address, unregistered contracts, `pq_*` calls and contract creation fail with `DelegateNotAuthorized` (#7).
- Live on Testnet: **Proof #12** (delegated `agent_spend`) and **Proof #13** (delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted sponsor, 0.05 XLM)`, `AgentHot` 29,800,000 -> 29,300,000 stroops, `ColdPq` and the reserve unchanged), both signed by a **separate Testnet agent key** that is not the fee payer.

### 3. 1-Ledger Post-Quantum Fleet Lockdown
- Vault Alpha, Beta and Gamma are CAP-85 `ExternalRef` vaults of `parsec-fleet-manager`. One ML-DSA-65 signature (`activate_fleet_lockdown`) repoints the shared reference to `parsec-lockdown-wasm` and freezes all 3 vaults in one ledger; every classical and agent entry point then fails with `LockdownError #100`, while `pq_withdraw` and `pq_detach_from_fleet` keep working.
- **The fleet guardian cannot directly withdraw funds:** it is a separate key from the vault custody guardian, and no fleet-manager entry point moves tokens. Any normal fleet upgrade it proposes waits behind a 14-day timelock (1,209,600 s) and emits an explicit on-chain `FleetUpgradeProposed` event, so the offline custody guardian of any vault can detach that vault with `pq_detach_from_fleet` before the upgrade can execute. `execute_fleet_upgrade` also fails with `FleetError #7 LockdownActive` during a lockdown; only the guardian-signed `restore_fleet_normal` lifts it.

### 4. Protocol 30 Host Bug, Isolated With Live Controls
- Recording-mode simulation of any call that Vault Alpha must authorize fails inside the host: `HostError: Error(Context, InternalError)`, diagnostic `host.0.storage.try_borrow_mut failed`.
- `scripts/prove-p30-bug-controls.mjs` isolates the cause on live Testnet ([`deployments/p30-bug-controls.json`](deployments/p30-bug-controls.json)): the same `XLM_SAC.approve` recorded against a standalone `parsec-treasury` deployed as a normal `Wasm` executable **succeeds** (Control A), and the `ExternalRef` Vault Alpha itself executes `deposit_muxed` (a `G...` account authorizes) and `get_state` in recording mode **successfully** (Control B). The failure needs both an `ExternalRef` executable and that contract authorizing itself as a CustomAccount.
- Workaround: build the `SorobanAuthorizationEntry` explicitly, sign it (ML-DSA-65 or a CAP-71 delegate) and simulate in enforcing mode. `POST /api/demo/verify-p30-auth` re-checks the recorded proof and the bug live.

## Post-Quantum vs Classical Key Roles

| Role | Algorithm | Where it lives | What it can do |
|---|---|---|---|
| Vault custody guardian (Vault Alpha/Beta/Gamma, `parsec-channel` token registry and channel guardian) | ML-DSA-65 (CAP-87), stored on-chain as a 36-byte commitment | Offline, local `.env` only (`PARSEC_VAULT_GUARDIAN_SEED_HEX`); never on the hosted API or in CI | `pq_withdraw` (any bucket), `pq_set_agent_policy`, `pq_register_token` (vaults and channel), `pq_set_reconciler`, `pq_rotate_guardian`, `pq_detach_from_fleet`, `__check_auth` with a PQ signature, channel `pq_freeze_channel` / `pq_reclaim_after_wait` |
| Fleet lockdown guardian (`parsec-fleet-manager`) | ML-DSA-65 | Hosted API may hold it (`PARSEC_FLEET_GUARDIAN_SEED_HEX`) for the shared demo | `activate_fleet_lockdown`, `restore_fleet_normal`, `deploy_fleet_vault`, propose a timelocked upgrade. Cannot move funds |
| CAP-71 delegated agent (Testnet) | Ed25519 `G...` | Local `.env` only (`PARSEC_AGENT_SECRET`), separate from the fee payer | Delegated `agent_spend` and bounded direct `SAC.transfer` from `AgentHot`, within its own `AgentPolicy` (Proofs #12, #13) |
| Hosted demo agent and fee payer / sponsor | Ed25519 `G...` | Hosted API (`PARSEC_FEE_PAYER_SECRET`) | Pays fees (Stellar Stage-1 envelope), relays writes, is the registered reconciler, and is the policy-bound agent of the live `agent_spend` demo ($1/tx, $5/day, sponsor-only allowlist) |
| MPP channel voucher signer | Ed25519 | Published demo seed (`DEMO_MPP_ED25519_SEED_HEX`) | Signs vouchers that can only pay the recipient fixed at `open_channel` |

The outer Stellar transaction envelope is always classical Ed25519 (Stage 1); post-quantum checks run inside Soroban.

## Who Uses Parsec & When

- **Teams running autonomous trading, ops or support agents with a Stellar treasury.** Each agent key gets its own on-chain per-tx and daily USD caps, cooldown and allowlist, and can only reach the 10% `AgentHot` bucket. Direct `SAC.transfer` payments from the vault, the authorization shape x402 / MPP smart-account clients use, stay within the same limits (see the client caveat in Section 2).
- **DAOs and fintechs with multi-vault custody.** One fleet lockdown key freezes every vault in one ledger; a separate offline custody key controls withdrawals and policies, and every vault can detach from a proposed upgrade during its 14-day timelock.
- **API sellers that charge AI agents per token or per call.** A buyer locks a USD-capped deposit in `parsec-channel`, signs one Ed25519 voucher per token off-chain, and the seller settles the last voucher in one transaction into a `W...` sub-account.

## 5-Step Judging Quick Start (2 minutes, 0 setup)

1. Open https://parsec-treasury.onrender.com, Tab 1, press `Stream 40 Tokens`, then `Settle On-Chain`: your browser signs the vouchers, the API verifies each one, and `settle_voucher` + `reconcile_direct_muxed_deposit` land on Testnet with explorer links. If earlier visitors left less than 1 XLM in channel `#1` (the demo voucher key is public, so anyone can settle a large voucher), the API first submits a 5 XLM sponsor `top_up`, sized to stay under the channel's USD cap, so Step 1 keeps working.
2. Hit the HTTP 402 gate. Without a voucher it answers `402` with a `WWW-Authenticate: Stellar-MPP` challenge; a forged voucher gets `401`:
   ```bash
   curl -s -i -X POST https://parsec-treasury.onrender.com/api/mpp/inference
   curl -s -X POST https://parsec-treasury.onrender.com/api/mpp/inference -H 'Authorization: Stellar-Voucher {"channelId":"1","cumulativeStroops":"10000","seq":999999,"sigHex":"00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"}'
   ```
3. Watch the on-chain cap block a spend (live Soroban simulation, nothing submitted): 2 XLM is allowed, 20 XLM fails with `#13 PerTxCapExceeded`. The live agent loop submits allowed spends and refills `AgentHot` automatically when consecutive visitors have drained it below 1 XLM:
   ```bash
   curl -s -X POST https://parsec-treasury.onrender.com/api/demo/simulate-spend -H 'content-type: application/json' -d '{"amountXlm":20}'
   curl -s -X POST https://parsec-treasury.onrender.com/api/demo/agent-spend -H 'content-type: application/json' -d '{"amountXlm":0.05}'
   curl -s -X POST https://parsec-treasury.onrender.com/api/demo/agent-spend -H 'content-type: application/json' -d '{"amountXlm":20}'
   ```
4. Tab 3: `Lock All 3 Vaults (1 Ledger)`, then `Restore Normal Fleet` (the API signs only these two actions with its server-held fleet guardian key and auto-restores after 120 s). A second demo lockdown while the fleet is locked returns `409 FleetAlreadyLocked` and never moves the restore time, and a demo re-lock within 3 minutes of a restore returns `429 LockdownCooldownActive`, so one visitor cannot keep the shared fleet frozen. While the fleet is locked, every tab shows a calm lockdown banner with the countdown, so `#100` never looks like a broken app.
5. Proof Ledger: press `Verify Live Proof on Testnet`. Rows are `PASS`, `SKIPPED` (the fresh enforcing simulation needs the offline vault guardian, which never runs on the hosted API) or `FAIL`; the recorded Testnet tx, the guardian commitment and the recording-mode bug are verified live. With a clone, `pnpm install && pnpm build && pnpm verify:judge` runs the full read-only scorecard.

## What Is Live On-Chain vs What Is Simulated

| Piece | Status |
|---|---|
| 5 Soroban contracts (`parsec-price-guard`, `parsec-treasury` x3 vaults, `parsec-fleet-manager`, `parsec-channel`, `parsec-lockdown-wasm` standby image) | Live on Stellar Testnet |
| Reflector SEP-40 `XLM/USD` and `USDC/USD` through `parsec-price-guard` | Live reads on Testnet |
| CAP-87 ML-DSA-44/65/87 guardian verification (`env.crypto().ml_dsa_*_verify`) | Live on Testnet |
| CAP-85 `ExternalRef` 1-ledger fleet lockdown and restore | Live on Testnet |
| CAP-71 delegated `agent_spend` and bounded direct `SAC.transfer` with per-delegate USD limits | Live on Testnet (Proofs #12, #13) |
| CAP-84 `W...` muxed deposits and the 70/20/10 waterfall on all 3 vaults | Live on Testnet (Alpha 30 XLM, Beta 5 XLM, Gamma 5 XLM) |
| ML-DSA-65 token registry on `parsec-channel` (`pq_register_token`) | Live on Testnet |
| MPP vouchers: client-side Ed25519 signing, server-side verification, on-chain `settle_voucher` | Live; settlement is a real Testnet transaction |
| Text returned by the MPP token stream and `/api/mpp/inference` | Simulated: a deterministic text corpus, not a hosted language model |
| Shared demo lockdown / restore | Signed by the server-held fleet guardian (`fleet_lock` / `fleet_rest` only), auto-restored after 120 s; a repeat lockdown gets `409`, a re-lock within 3 minutes of a restore gets `429` |
| Live agent loop (`POST /api/demo/agent-spend`, MCP `parsec_execute_agent_spend`) | Live: an allowed `agent_spend` is a real Testnet transaction; a blocked one returns the on-chain error and is never submitted |
| `Test Browser ML-DSA-65 Signing` button | Runs only in your browser with a throwaway key (ML-DSA is loaded on demand); nothing is sent |
| Red-team presets, spend simulator, heartbeat | Live Soroban simulations; nothing is submitted (0 XLM) |
| Transaction envelope | Classical Ed25519 Testnet fee payer (Stellar Stage 1) |
| Audit status | Unaudited hackathon code, Testnet only |

```mermaid
flowchart LR
    Client["CLI / MCP / Browser / x402 client"] -->|"HTTP 402 + Ed25519 Vouchers"| API["MPP Streaming API"]
    API -->|"settle_voucher"| Channel["parsec-channel"]
    Channel -->|"W... Muxed Transfer"| Treasury["parsec-treasury (70/20/10)"]
    Channel -->|"USD cap at open / top_up"| Guard["parsec-price-guard (SEP-40)"]
    Agent["Bounded Agent (CAP-71 delegate)"] -->|"agent_spend or SAC.transfer from AgentHot"| Treasury
    Guardian["ML-DSA-65 Fleet Guardian"] -->|"CAP-87 + CAP-85"| Fleet["parsec-fleet-manager"]
    Fleet -->|"ExternalRef"| Treasury
    Fleet -->|"1-Block Freeze"| Lockdown["parsec-lockdown-wasm"]
```

## Verified Live Stellar Testnet Evidence

Deployed and verified live on Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`) by `pnpm deploy:testnet` at `2026-12-23T05:48:46Z` (Round 4). The full machine-readable record is in [`deployments/testnet.json`](deployments/testnet.json).

### Deployed Contracts & WASM Hashes
| Component | Contract ID / Sample Address | Optimized WASM Hash (size) |
|---|---|---|
| `parsec-price-guard` (live Reflector SEP-40) | [`CB5AAQEOEVLBBPWYX7CNMVKDAYSNBOGQC3HDM6OQD7EKNAXYTJGNZGFI`](https://stellar.expert/explorer/testnet/contract/CB5AAQEOEVLBBPWYX7CNMVKDAYSNBOGQC3HDM6OQD7EKNAXYTJGNZGFI) | `e742b6060c2b85b1e8c7acc6eeaf622ceb0a3f88cfeb59b89cade1539ed12f3f` (10,397 B) |
| `parsec-fleet-manager` | [`CCJV5ZHEIEI7TKFVYQQ4PIUT7MLKAFZIVXAHVN4Q77GKSGEZ7ZWNEURK`](https://stellar.expert/explorer/testnet/contract/CCJV5ZHEIEI7TKFVYQQ4PIUT7MLKAFZIVXAHVN4Q77GKSGEZ7ZWNEURK) | `02f4627ce059190ec15b0d47b9a416c566fab8a755245da05ff5fe8b9790d8ae` (13,257 B) |
| `parsec-channel` | [`CCTMGFZ47JZY6I5I5BRXHLJXBVAENNHR335DTA6CJ2JWMIVRP76OBUUN`](https://stellar.expert/explorer/testnet/contract/CCTMGFZ47JZY6I5I5BRXHLJXBVAENNHR335DTA6CJ2JWMIVRP76OBUUN) | `7c6034ab0661c474a563ec4b0f5f1d2c0c71301be8ffacea9841d3ffdee340b8` (21,349 B) |
| `Vault Alpha` (`parsec-treasury`) | [`CBWDUZ6XMV4DTKE5ZAHBVAKOJU74CA4IRB5ONHGQVT3J7LQ7EHWMRX2I`](https://stellar.expert/explorer/testnet/contract/CBWDUZ6XMV4DTKE5ZAHBVAKOJU74CA4IRB5ONHGQVT3J7LQ7EHWMRX2I) | `55b0308dae806547962c62a00a1f48ddc66c0aec3f7f36704260b5fa3dfc3bca` (33,672 B) |
| `Vault Beta` (`parsec-treasury`) | [`CAP53BPKR2ODWTXMQSNWKCJOBVEQWMA2QYSM4VBB4GTQC7KKM3WGVE3S`](https://stellar.expert/explorer/testnet/contract/CAP53BPKR2ODWTXMQSNWKCJOBVEQWMA2QYSM4VBB4GTQC7KKM3WGVE3S) | same treasury WASM |
| `Vault Gamma` (`parsec-treasury`) | [`CBZFKYXA4R2XUOQCGVI4GJTNQ72XKIWF6PVI72YHP36UGXRGRZY2ZLFI`](https://stellar.expert/explorer/testnet/contract/CBZFKYXA4R2XUOQCGVI4GJTNQ72XKIWF6PVI72YHP36UGXRGRZY2ZLFI) | same treasury WASM |
| `parsec-lockdown-wasm` | Standby CAP-85 emergency image | `611cb77af85a1b0cb3b433b7ca526b93993345ae77f64fccf195e822f65e4b8c` (14,328 B) |
| P30 control vault (standalone `parsec-treasury`, normal `Wasm` executable, holds no funds) | [`CCHH6PSGCFIVR6K2GXDPW3SQ5H5YXYYXE33QXXQKOFU5S7KEJHPN5A5Q`](https://stellar.expert/explorer/testnet/contract/CCHH6PSGCFIVR6K2GXDPW3SQ5H5YXYYXE33QXXQKOFU5S7KEJHPN5A5Q) | same treasury WASM |
| Separate CAP-71 agent key (public) | `GBFF37AEY5WXXVUDY56T3KL2KSATS2AA36DD57LB6K4NH6FJM35HRKBM` | - |
| Sample `W...` sub-account (`#4021`) | `WBWDUZ6XMV4DTKE5ZAHBVAKOJU74CA4IRB5ONHGQVT3J7LQ7EHWMQAAAAAAAAAAPWVRFC` | - |

WASM sizes are the optimized outputs of `stellar contract build` (stellar 30.1.0).

### Verified Testnet Proof Transactions
| # | Proof Flow | Verified Transaction |
|---|---|---|
| 1 | `deposit_muxed` (`W... #4021`, 30 XLM -> 70/20/10 split) | [`49d9eee8...923b1272`](https://stellar.expert/explorer/testnet/tx/49d9eee8a22b5ec8dfa20e870f9e9bcfd47e5e23149126ec90476ff1923b1272) |
| 2 | `pq_set_agent_policy` (ML-DSA-65; $1.00/tx, $5.00/day, allowlist = sponsor) | [`f04dd8af...0b58f154`](https://stellar.expert/explorer/testnet/tx/f04dd8af322c6d5793a26bacccae836fcca3ea710677459a35039d000b58f154) |
| 3 | `agent_spend` (0.01 XLM, SEP-40 bounded) | [`31c134c3...a52c9b22`](https://stellar.expert/explorer/testnet/tx/31c134c3d5f77903effae5fd3cb9bf6b676a6dc496c27e08d1ca6265a52c9b22) |
| 4 | `open_channel` (`#1`, XLM SAC, SEP-40 USD cap) | [`283c1c2d...b0b22017`](https://stellar.expert/explorer/testnet/tx/283c1c2dae21fa36ea69d3ab1eca78ce19802ad34c378f0e7df9bd9bb0b22017) |
| 5 | `settle_voucher` (10-token off-chain stream -> 1 on-chain tx) | [`893bece9...cb75265b`](https://stellar.expert/explorer/testnet/tx/893bece989d4cfaa8db0cc76fa52f629d93163df32ad9bd28df6659ccb75265b) |
| 6 | `reconcile_direct_muxed_deposit` (reconciler-authorized delta -> DefaultSplit 70/20/10) | [`23bcf928...b159cea2`](https://stellar.expert/explorer/testnet/tx/23bcf928ed06747c8ebdaf78e0228142f5ed0a0c63d0efed5840eb4ab159cea2) |
| 7 | `pq_withdraw` (ML-DSA-65, 0.1 XLM from `ColdPq`, `@parsec/sdk` signer) | [`c74bbaae...e5ab8050`](https://stellar.expert/explorer/testnet/tx/c74bbaaec876f16125e24f168d4e2d81a8fd0792a9773d7f1025c20fe5ab8050) |
| 8 | `pq_withdraw` (signed by the `parsec-recovery.html` code path, submitted with its exact `stellar contract invoke` command) | [`2864eb11...b8dfc562`](https://stellar.expert/explorer/testnet/tx/2864eb11597a3dbd67c8375715cc65a8dfba95ca5ac4e6d6d315744ab8dfc562) |
| 9 | `activate_fleet_lockdown` (ML-DSA-65, 3 vaults frozen in 1 ledger, `3,959,145` CPU) | [`ee2e2c2b...13cc686c`](https://stellar.expert/explorer/testnet/tx/ee2e2c2b283ea6c2faa76f17c8874d910087fd3b6c8362b85b1e5b7513cc686c) |
| 10 | `restore_fleet_normal` (ML-DSA-65, 3 vaults restored, `3,967,062` CPU) | [`14d37ec2...bfdaf583f5`](https://stellar.expert/explorer/testnet/tx/14d37ec2461ec680b37016453216b79c7bf1ca8dc20a463be97797bfdaf583f5) |
| 11 | `CustomAccount::__check_auth` (CAP-87 ML-DSA-65 enforcing auth on CAP-85 Vault Alpha, `4,032,919` CPU) | [`1aefde95...ce822c4b`](https://stellar.expert/explorer/testnet/tx/1aefde95097eee43f2f9ed9e6b277813f7c32adbf5fdbf474ec95bafce822c4b) |
| 12 | CAP-71 delegated `agent_spend` (Vault Alpha -> allowlisted sponsor recipient, authorized by separate CAP-71 agent key, 0.01 XLM, `7,781,490` CPU) | [`1221ca70...fd4a1f42`](https://stellar.expert/explorer/testnet/tx/1221ca70291b50dcf5f7e026f537f74735e352b77c35a3f43008c095fd4a1f42) |
| 13 | CAP-71 delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted sponsor, 0.05 XLM)` authorized by `ParsecTreasury::__check_auth` (x402 / MPP smart-account shape, `4,889,688` CPU, `AgentHot` -500,000 stroops) | [`f752fca7...8552f89b`](https://stellar.expert/explorer/testnet/tx/f752fca7f664f40b197d86520f716708cad0f22f381c6955153218e48552f89b) |

Supporting transactions (also in `recentTxs`): Vault Beta and Gamma `deposit_muxed` 5 XLM each ([`71ece95f...`](https://stellar.expert/explorer/testnet/tx/71ece95fa096e643df529f200405f880d61184697d27493738719881f6fe433b), [`625abf51...`](https://stellar.expert/explorer/testnet/tx/625abf510eefffe943e5d8a324d15d284ecaad1c6afbd87a3b58da525ee1d805)), the ML-DSA-65 `parsec-channel` `pq_register_token` for XLM and USDC ([`b31fb341...`](https://stellar.expert/explorer/testnet/tx/b31fb3413d9a5b6fdb3c3cda3fd2e1790e2bf5f492fe4ad516f9f1bd5d73d557), [`0751c88c...`](https://stellar.expert/explorer/testnet/tx/0751c88c311fb5d7d9c482bd1e2078a163773db0e445f3c53376679e097fa12f)), and the P30 control vault deploy ([`8c034fbe...`](https://stellar.expert/explorer/testnet/tx/8c034fbeee32733f6b5493da2745bc9f12aa5e9a11dd48efbad5eddaec5cdabf)).

### Verified Live Measurements
- **ML-DSA-65 enforcing CPU:** `3,959,145` instructions for `activate_fleet_lockdown` and `4,032,919` for `CustomAccount::__check_auth` on Vault Alpha (about 4% of the 100M per-transaction budget, about 4.8x to 4.9x a ~820k Ed25519 baseline).
- **Delegated CAP-71 rejections (enforcing simulations with the separate agent key):** `XLM_SAC.approve` -> `#7 DelegateNotAuthorized`; transfer to a non-allowlisted recipient -> `#10 RecipientNotAllowlisted`; transfer of `AgentHot + 1 stroop` -> `#15 InsufficientBucketBalance`; transfer on an unregistered SAC -> `#7 DelegateNotAuthorized`. The host surfaces each as `Error(Auth, InvalidAction)`; the contract code is decoded from the diagnostic events.
- **Protocol 30 controls (ledger 6,396,290):** baseline recording `XLM_SAC.approve(Vault Alpha)` FAILED (`host.0.storage.try_borrow_mut failed`); Control A on the `Wasm` control vault SUCCESS (`1,512,919` CPU, one recorded `sorobanCredentialsAddressV2` entry for the control vault); Control B `VaultAlpha.deposit_muxed` SUCCESS (`1,811,557` CPU, source-account auth) and `VaultAlpha.get_state` SUCCESS. Vault Alpha's executable is `contractExecutableExternalRef` (owner `parsec-fleet-manager`, tag `parsec-fleet-v1`); the control vault's is `contractExecutableWasm`.
- **During lockdown:** Vault Alpha `is_lockdown_image() == true`, `agent_spend` fails with `#100 LockdownError::FleetEmergencyLockdown`, read-only views stay available.
- **Red-team simulations:** 10,000 XLM spend -> `#13 PerTxCapExceeded`; unlisted recipient -> `#10 RecipientNotAllowlisted`; unknown feed -> `#4 GuardError::InsufficientQuorum`; vault token-symbol spoof -> `#21 InvalidAssetSymbol`; channel token-symbol spoof (USDC priced as XLM) -> `#18 ChannelError::InvalidAssetSymbol`.
- **TTL (`pnpm extend:ttl`):** all 6 contract instances, all 5 WASM code entries and all 35 live persistent data entries (46 tracked entries: the 70/20/10 buckets, totals, `SubAccountTotal #4021` and token symbols of all 3 vaults, Vault Alpha's sponsor, separate CAP-71 agent and vault-level delegated-spend policies with their delegate and cooldown entries, `parsec-channel` token symbols and channel `#1` state, and the `FleetVaultAt` registry) were extended at ledger 6,396,366 to at least 1,050,953 ledgers ahead (about 60 days, late February 2027) in 43 `ExtendFootprintTTL` transactions for 42.19 XLM of rent. The P30 control vault instance was extended to ledger 7,446,377. Sponsor balance after the run: 9,535 XLM (target >= 5,000).

## How to Run

### Prerequisites
- `rustc 1.100.1` (`wasm32v1-none` target)
- `stellar 30.1.0`
- `node v22.14.0` and `pnpm 10.28.0`

### Environment Configuration
Copy `.env.example` to `.env` (`pnpm deploy:testnet` writes it). Secrets are only ever runtime environment variables and the gitignored `.env`.

- **Zero-secret local startup:** with `PARSEC_FEE_PAYER_SECRET` unset, the API generates an ephemeral Testnet keypair in memory, funds it through Friendbot on the first write, and logs only its public key. Read-only routes spend 0 XLM.
- **Key separation:** `PARSEC_FLEET_GUARDIAN_SEED_HEX` (fleet lockdown only; the only guardian seed a hosted API may hold), `PARSEC_VAULT_GUARDIAN_SEED_HEX` (vault custody and channel token registry; offline, local only), `PARSEC_AGENT_SECRET` (separate CAP-71 agent; local only). `pnpm deploy:testnet` reuses existing values from a local `.env`, otherwise generates fresh ones, and pins the public guardian commitments in `deployments/testnet.json`.

### Build & Test
```bash
stellar contract build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace

pnpm install
pnpm build            # no Vite chunk-size warning: ML-DSA and React are split into their own chunks
pnpm typecheck
pnpm test
pnpm test:e2e         # API on an ephemeral port, live Testnet, read-only

pnpm deploy:testnet                          # full redeploy + Proofs #1 to #10, #12, #13
node scripts/prove-custom-account-auth.mjs   # Proof #11 (needs the local vault guardian seed)
node scripts/prove-p30-bug-controls.mjs      # P30 control experiments
pnpm extend:ttl                              # instances, WASM codes, live data to >= 1,050,000 ledgers; sponsor >= 5,000 XLM

pnpm verify:judge     # one-command read-only judge verifier, exit 0 only on 100% PASS
pnpm heartbeat        # 15 read-only live guard runs -> deployments/live-runs.json
node scripts/check-hygiene.mjs
```

Current results: `cargo test --workspace` 152 Rust tests (35 channel, 20 fleet manager, 8 lockdown, 17 price guard, 62 treasury, 10 types); `pnpm test` 406 TypeScript tests (123 `@parsec/sdk`, 30 `@parsec/cli`, 20 `@parsec/mcp`, 215 `@parsec/api`, 18 `@parsec/web` component tests in jsdom); `pnpm test:e2e` 23/23 checks and `pnpm verify:judge` 20/20 checks (100% PASS) against the Round-4 Testnet fleet.

### Single-Process Hosting (Render / Railway / Fly / VPS)
After `pnpm build`, `apps/api` serves the Mission Control UI, the JSON API and `/api/recovery-html` from one port (`PORT`, then `PARSEC_API_PORT`, default `8787`). The root `Dockerfile` builds everything into one image:

```bash
docker build -t parsec .
docker run -p 8787:8787 \
  -e PARSEC_FEE_PAYER_SECRET=<testnet-only sponsor secret> \
  -e PARSEC_MPP_ED25519_SEED_HEX=<seed matching the deployed channel commitment> \
  -e PARSEC_FLEET_GUARDIAN_SEED_HEX=<private Testnet fleet guardian seed written to .env by pnpm deploy:testnet> \
  parsec
```

Contract IDs are read from `deployments/testnet.json`. Behind a TLS-terminating proxy the API builds absolute URLs from the real `https://` origin. `GET /api/state` sits behind a 15-second stale-while-revalidate cache (`X-Parsec-Cache: MISS | HIT | STALE`; `?fresh=1` always reads the chain).

## CLI & MCP Quickstart

```bash
parsec keygen --alg ml-dsa-65
parsec muxed CBWDUZ6XMV4DTKE5ZAHBVAKOJU74CA4IRB5ONHGQVT3J7LQ7EHWMRX2I 4021
parsec decode WBWDUZ6XMV4DTKE5ZAHBVAKOJU74CA4IRB5ONHGQVT3J7LQ7EHWMQAAAAAAAAAAPWVRFC
parsec price --asset XLM
parsec discover http://127.0.0.1:8787
parsec pay http://127.0.0.1:8787/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle
parsec fleet status
```

```json
{ "mcpServers": { "parsec": { "command": "node", "args": ["<parsec-checkout>/packages/mcp/dist/index.js"], "env": { "PARSEC_API_URL": "http://127.0.0.1:8787" } } } }
```

The same 10 tools are available remotely at `POST /mcp` (`{"type": "http", "url": "<origin>/mcp"}`). `parsec_execute_agent_spend` is the only tool that can submit a transaction (`readOnlyHint: false`). `pnpm demo:mcp` runs a real MCP client against the built server.

## What Parsec Enforces, and What It Doesn't
- **Enforced on-chain:** ML-DSA-44/65/87 guardian verification (CAP-87); the 70/20/10 `W...` waterfall (CAP-84); CAP-71 delegated `agent_spend` and bounded direct `SAC.transfer` with per-delegate USD limits and the `AgentHot` firewall; SEP-40 median, staleness and divergence USD caps; guardian-registered token symbols on vaults and on `parsec-channel` (both ML-DSA-65); monotonic voucher settlement with the USD cap checked when funds are locked; reconciler-only `reconcile_direct_muxed_deposit`; 14-day timelocked fleet upgrades vs the 1-ledger emergency lockdown.
- **Not enforced by contracts:** Stellar's outer transaction envelope still requires a classical Ed25519 fee-payer signature (Stage 1). The Testnet relay uses a Testnet-only sponsor account. This codebase is an unaudited hackathon implementation. See [`SECURITY.md`](SECURITY.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), [`DIFFICULTIES.md`](DIFFICULTIES.md) and [`AUDIT_REPORT.md`](AUDIT_REPORT.md).

## Appendix: Integrations

- **Remote MCP over HTTP (`POST /mcp`, `GET /mcp`):** stateless Streamable HTTP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`). Errors: `-32700`, `-32600`, `-32601`, `-32602`.
  ```bash
  curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```
- **Agent discovery:** `GET /llms.txt`, `GET /skill.md`, `GET /.well-known/parsec.json` (contracts, MCP catalog, MPP pricing, endpoints), `GET /api/audit-log` and `/api/audit-log.csv` (the 13 deployment proofs, session events and recent RPC events). The MCP catalog, CLI help and well-known document come from one shared catalog in `@parsec/sdk`.
- **Signed webhooks:** blocked spends (`policy.cap_exceeded`, `policy.recipient_not_allowlisted`), red-team blocks and fleet lockdown / restore emit events signed with `X-Parsec-Signature-256: sha256=<HMAC-SHA256>` (`PARSEC_WEBHOOK_SECRET` or a per-process key). Routes: `GET /api/webhooks/events`, `POST /api/webhooks/verify`, `POST /api/webhooks/test`.
- **Live stats and heartbeat:** `pnpm heartbeat` appends SHA-256 fingerprinted read-only guard runs to [`deployments/live-runs.json`](deployments/live-runs.json) (8 checks per run, including the pinned guardian commitments). `GET /api/stats` (SHA-256 sealed), `POST /api/stats/check`, `GET /api/snapshot`; `/?view=stats` re-derives the hash in the browser. The committed log holds 15 runs against the Round-4 fleet, all 8/8 PASS, at ledgers 6,396,444 to 6,396,463 (XLM $0.1126, USDC $0.9997).
- **Mission Control extras:** CAP-84 Sub-Account Studio (W... encoder, decoder, QR, 70/20/10 preview), Plain / Technical modes (`?mode=plain|technical`), Fleet Exposure & Rent Savings Calculator, in-browser ML-DSA benchmark and Policy Builder (ML-DSA loaded on demand).
- **Telegram bot and Mini App (optional):** `POST /api/telegram/webhook` is a read-only bot (`/start`, `/help`, `/fleet`, `/check <amount>`, `/stats`, `/proofs`, inline buttons) and the Mini App is the SPA at `/?tg=1` with a self-hosted bridge (no CDN script). `PARSEC_TELEGRAM_BOT_TOKEN` and `PARSEC_TELEGRAM_WEBHOOK_SECRET` are optional; without a token the webhook runs as a dry run that returns the reply in JSON. `GET /api/telegram/status` reports the configuration as booleans.
- **Security headers:** the SPA sends `default-src 'self'; script-src 'self'; ...; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`; the offline recovery signer (`/recovery`, `/api/recovery-html`) sends `X-Frame-Options: DENY` and a hash-pinned `default-src 'none'` policy.

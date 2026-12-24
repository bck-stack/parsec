# Parsec Technical Reference

[Back to the README](../README.md)

Parsec is a post-quantum (ML-DSA) treasury built natively on Stellar Protocol 30 ("Bell"). Every deposit is split 70/20/10 into a Cold PQ vault, a Time-Locked Reserve and an Agent Hot wallet, and an AI agent can only ever spend from Agent Hot, within a guardian-signed USD policy, whether it calls the vault or pays straight from it as a CAP-71 smart account. Parsec vaults pay standard x402 v2 resources through the published `@x402/stellar` package (Proof #14). A Stellar-native HTTP 402 voucher channel inspired by MPP covers per-token streams; that channel is not wire-compatible with `@stellar/mpp`.

## The Four Core Pieces

### 1. AI Agent Treasury Firewall
- Every `deposit_muxed` into a CAP-84 `W...` sub-account is partitioned on-chain: `ColdPq` 70%, Time-Locked Reserve 20% (`Bucket::TaxReserve`, locked until `tax_unlock_timestamp`), `AgentHot` 10%.
- **Accounting scope:** the 70/20/10 balances (`BucketBalance(Bucket, Address)`, keyed by bucket and token) are vault-wide, so every `W...` sub-account of a vault shares the same `ColdPq`, Time-Locked Reserve and `AgentHot` buckets. `SubAccountTotal(muxed_id, token)` tracks the cumulative deposits credited to each `W...` sub-account ID, which attributes deposits to customers, invoices or agents without deploying per-customer contracts. This is deposit attribution, not per-tenant bucket isolation; tenants that need separate balances need separate vaults.
- An agent key is bounded by its guardian-signed `AgentPolicy`: a per-transaction USD cap, a USD cap per rolling 24 hours, a cooldown (`min_interval_secs`), a recipient allowlist and an expiry, all priced through `parsec-price-guard`. The guard needs both live sources, Reflector and RedStone (through the `parsec-redstone-adapter` SEP-40 contract), takes their median, applies a staleness window per source and rejects prices more than 5% apart. Its configuration is owned by an ML-DSA guardian, not by an admin account.
- **A leaked agent key is bounded, not unlimited:** each payment must fit the per-tx cap ($1.00 on Vault Alpha), all payments of any 24 hours together must fit the daily cap ($5.00), payments must respect the cooldown, every recipient must be on the allowlist (one independent merchant account), and no payment can ever take more than the `AgentHot` bucket holds (10% of deposits). `ColdPq` and the Time-Locked Reserve are reachable only with the ML-DSA vault custody guardian.

### 2. CAP-71 Smart-Account Spend Limits (including direct `SAC.transfer`)
- `ParsecTreasury::__check_auth` is a CAP-71 custom account. With an ML-DSA guardian signature it authorizes any call, but every transfer, burn or allowance is still charged to the vault buckets and none can touch the reserve before its unlock time (`#16 TaxReserveLocked`). With no signature it takes the delegated path: every signing delegate must be registered, unrevoked, unexpired, allowlist every recipient, and fit its own per-tx cap, daily cap and cooldown (`AgentSpendWindow(delegate)`). Spends are summed per clock hour; the hour of a spend and the 24 hours after it count, so no 24 hours can hold more than the cap, whenever they start.
- The delegated path accepts exactly two context shapes: `Vault.agent_spend(agent = vault, ...)`, and a **bounded direct `transfer(from = vault, to, amount)` on a guardian-registered SAC** (`DataKey::TokenSymbol(token)`, exactly 3 arguments, `amount > 0`, `to` as `Address` or `MuxedAddress`). This is the call an x402 payment makes, so a Parsec vault pays x402 v2 resources with `@x402/stellar` 2.35.0. **Proof #14** is such a payment: the vault agent signs as a CAP-71 delegate, the package's facilitator verifies and settles it. The x402 vault runs the treasury WASM as a normal `Wasm` executable, because the client simulates in recording mode and the `ExternalRef` fleet vaults hit the Protocol 30 host bug in Section 4. `@stellar/mpp` 0.7.1 accepts only keypair payers, so a contract account cannot use it yet.
- **Firewall invariant:** for a direct `SAC.transfer`, `__check_auth` itself debits `AgentHot` and `TotalTracked` before the token contract moves the funds, and fails with `InsufficientBucketBalance` (#15) when `AgentHot` is short. `ColdPq` and the Time-Locked Reserve stay untouchable through this path too. `agent_spend` contexts are not debited in `__check_auth` (no double debit).
- `approve`, `transfer_from`, `burn`, transfers from any other address, unregistered contracts, `pq_*` calls and contract creation fail with `DelegateNotAuthorized` (#7).
- Live on Testnet: **Proof #12** (delegated `agent_spend`) and **Proof #13** (delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM)`, `AgentHot` 29,800,000 -> 29,300,000 stroops, `ColdPq` and the reserve unchanged) and **Proof #14** (x402, `AgentHot` 100,000,000 -> 99,500,000), all signed by a **separate Testnet agent key** that is not the fee payer. The same x402 flow with 20 XLM is refused with `#13 PerTxCapExceeded`, and with an unlisted payee with `#10 RecipientNotAllowlisted`.
- **Live agent:** a language model holds that agent key on the site and its prompt contains no spending rules. Visitors write its instructions; each payment it attempts goes through `__check_auth` (`GET /api/agent`, `POST /api/agent/run`). A refused payment is submitted as well: `__check_auth` returns the same error inside a real transaction, which the ledger keeps as `FAILED`. A failed simulation does not say which ledger entries the check reads, so the API takes them from the last payment of that vault that passed (`apps/api/src/refusal.ts`).

### 3. 1-Ledger Post-Quantum Fleet Lockdown
- Vault Alpha, Beta, Gamma and 22 more are CAP-85 `ExternalRef` vaults of `parsec-fleet-manager`. One ML-DSA-65 signature (`activate_fleet_lockdown`) repoints the shared reference to `parsec-lockdown-wasm` and freezes all 25 vaults in one ledger. The cost does not grow with the fleet: `3,963,572` CPU instructions with 3 vaults and `3,963,572` with 25. Every classical and agent entry point then fails with `LockdownError #100`, while `pq_withdraw` and `pq_detach_from_fleet` keep working.
- The x402 vault keeps its own code instead of the shared reference, so it asks `parsec-fleet-manager.is_lockdown_active()` before every agent payment. During a freeze it answers `#24 FleetLockedDown`, and also when the fleet manager cannot be read.
- **The fleet guardian cannot directly withdraw funds:** it is a separate key from the vault custody guardian, and no fleet-manager entry point moves tokens. Any normal fleet upgrade it proposes waits behind a 14-day timelock (1,209,600 s) and emits an explicit on-chain `FleetUpgradeProposed` event, so the offline custody guardian of any vault can detach that vault with `pq_detach_from_fleet` before the upgrade can execute. `execute_fleet_upgrade` also fails with `FleetError #7 LockdownActive` during a lockdown; only the guardian-signed `restore_fleet_normal` lifts it.

### 4. Working Around a Protocol 30 Host Bug
- Recording-mode simulation of any call that Vault Alpha must authorize fails inside the host: `HostError: Error(Context, InternalError)`, diagnostic `host.0.storage.try_borrow_mut failed`.
- `scripts/prove-p30-bug-controls.mjs` isolates the cause on live Testnet ([`deployments/p30-bug-controls.json`](../deployments/p30-bug-controls.json)): the same `XLM_SAC.approve` recorded against a standalone `parsec-treasury` deployed as a normal `Wasm` executable **succeeds** (Control A), and the `ExternalRef` Vault Alpha itself executes `deposit_muxed` (a `G...` account authorizes) and `get_state` in recording mode **successfully** (Control B). The failure needs both an `ExternalRef` executable and that contract authorizing itself as a CustomAccount.
- The host fix is [stellar/rs-soroban-env#1783](https://github.com/stellar/rs-soroban-env/pull/1783), merged on 15 December 2026: the storage borrow stayed open while the Wasm behind the reference was loaded. As of 23 December the public Testnet RPC runs `30.0.1` (built 11 November) without it. When it is upgraded, `ExternalRef` vaults can use recording-mode clients too, and the live checks accept both results.
- Workaround: build the `SorobanAuthorizationEntry` explicitly, sign it (ML-DSA-65 or a CAP-71 delegate) and simulate in enforcing mode. `POST /api/demo/verify-p30-auth` re-checks the recorded proof and the RPC behaviour live.

## Post-Quantum vs Classical Key Roles

| Role | Algorithm | Where it lives | What it can do |
|---|---|---|---|
| Vault custody guardian (all fleet vaults and the x402 vault, `parsec-price-guard`, `parsec-channel` token registry and channel guardian) | ML-DSA-65 (CAP-87), stored on-chain as a 36-byte commitment | Offline, local `.env` only (`PARSEC_VAULT_GUARDIAN_SEED_HEX`); never on the hosted API or in CI | `pq_withdraw` (any bucket), `pq_set_agent_policy`, `pq_register_token` (vaults and channel), `pq_set_reconciler`, `pq_rotate_guardian`, `pq_detach_from_fleet`, `__check_auth` with a PQ signature, channel `pq_freeze_channel` / `pq_reclaim_after_wait` |
| Fleet lockdown guardian (`parsec-fleet-manager`) | ML-DSA-65 | Hosted API may hold it (`PARSEC_FLEET_GUARDIAN_SEED_HEX`) for the shared demo | `activate_fleet_lockdown`, `restore_fleet_normal`, `deploy_fleet_vault`, propose a timelocked upgrade. Cannot move funds |
| CAP-71 delegated agent (Testnet) | Ed25519 `G...` | Local `.env` (`PARSEC_AGENT_SECRET`); separate from the fee payer | Delegated `agent_spend` and bounded direct `SAC.transfer` from `AgentHot`, within its own `AgentPolicy` (Proofs #12, #13, #14) |
| Hosted live agent | Ed25519 `G...` | Hosted API, derived from its server secret (HKDF-SHA256, `apps/api/src/server-keys.ts`) | The same bounded `SAC.transfer`, registered on the x402 vault only ($1/tx, $5/day, merchant-only allowlist) |
| Hosted demo agent and fee payer / sponsor | Ed25519 `G...` | Hosted API (`PARSEC_FEE_PAYER_SECRET`) | Pays fees (Stellar Stage-1 envelope), relays writes, is the registered reconciler, and is the policy-bound agent of the live `agent_spend` demo ($1/tx, $5/day, merchant-only allowlist) |
| MPP channel voucher signer | Ed25519 | Private on the API, derived from its server secret. Visitors sign with a throwaway session key made in their browser | Signs vouchers that can only pay the recipient fixed at `open_channel` |

The outer Stellar transaction envelope is always classical Ed25519 (Stage 1); post-quantum checks run inside Soroban.

## Quick Start (2 minutes, 0 setup)

1. Open https://parsec-treasury.onrender.com and write to the agent, or press `Overpay 20 XLM`. The model signs the payment and the vault refuses it with `#13`. `Buy one API call` settles 0.05 XLM on Testnet with an explorer link.
2. Tab 4, press `Stream up to 40 Tokens`, then `Settle On-Chain`: your browser signs the vouchers with a session key, the API verifies each one, and `settle_voucher` + `reconcile_direct_muxed_deposit` land on Testnet. If earlier visitors left less than 1 XLM in channel `#1`, the API first submits a 5 XLM sponsor `top_up`, sized to stay under the channel's USD cap.
3. `Create my own wallet` on the first screen, or tab 3 to pick the dollar caps and the payee first: the browser generates an ML-DSA-65 guardian and a real vault with 20 test XLM is deployed to Testnet (3 per hour and address). The live agent then pays from it. `Freeze the agent`, `Sign new limits` and `Take the savings out` are guardian signatures made in your browser and checked by the contract.
4. Hit the HTTP 402 gate. Without a voucher it answers `402` with a `WWW-Authenticate: Stellar-MPP` challenge; a forged voucher gets `401`:
   ```bash
   curl -s -i -X POST https://parsec-treasury.onrender.com/api/mpp/inference
   curl -s -X POST https://parsec-treasury.onrender.com/api/mpp/inference -H 'Authorization: Stellar-Voucher {"channelId":"1","cumulativeStroops":"10000","seq":999999,"sigHex":"00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"}'
   ```
5. Watch the on-chain cap block a spend (live Soroban simulation, nothing submitted): 2 XLM is allowed, 20 XLM fails with `#13 PerTxCapExceeded`. The live agent loop submits allowed spends and refills `AgentHot` automatically when consecutive visitors have drained it below 1 XLM:
   ```bash
   curl -s -X POST https://parsec-treasury.onrender.com/api/demo/simulate-spend -H 'content-type: application/json' -d '{"amountXlm":20}'
   curl -s -X POST https://parsec-treasury.onrender.com/api/demo/agent-spend -H 'content-type: application/json' -d '{"amountXlm":0.05}'
   curl -s -X POST https://parsec-treasury.onrender.com/api/demo/agent-spend -H 'content-type: application/json' -d '{"amountXlm":20}'
   ```
6. Tab 2: `Lock All 25 Vaults (1 Ledger)`, then `Restore Normal Fleet` (the API signs only these two actions with its server-held fleet guardian key and auto-restores after 120 s). A second demo lockdown while the fleet is locked returns `409 FleetAlreadyLocked` and never moves the restore time, and a demo re-lock within 3 minutes of a restore returns `429 LockdownCooldownActive`, so one visitor cannot keep the shared fleet frozen. While the fleet is locked, every tab shows a calm lockdown banner with the countdown, so `#100` never looks like a broken app.
7. Proof Ledger: press `Verify Live Proof on Testnet`. Rows are `PASS`, `SKIPPED` (the fresh enforcing simulation needs the offline vault guardian, which never runs on the hosted API) or `FAIL`; the recorded Testnet tx, the guardian commitment and the recording-mode behaviour are checked live. With a clone, `pnpm install && pnpm build && pnpm verify:live` runs the full read-only scorecard.

## What Is Live On-Chain vs What Is Simulated

| Piece | Status |
|---|---|
| 6 Soroban contracts, 30 live instances (`parsec-treasury` x25 fleet vaults and 1 x402 vault, `parsec-price-guard`, `parsec-redstone-adapter`, `parsec-fleet-manager`, `parsec-channel`) and the `parsec-lockdown-wasm` standby image | Live on Stellar Testnet |
| `XLM/USD` and `USDC/USD` from Reflector and RedStone through `parsec-price-guard`, quorum 2 of 2 | Live reads on Testnet |
| x402 v2 payment from a vault through `@x402/stellar` | Live on Testnet (Proof #14) |
| Live agent (`POST /api/agent/run`) | A hosted language model decides what to pay or buy; allowed payments up to 0.2 XLM settle on Testnet from the shared vault, larger allowed ones stop after the enforcing simulation; from your own vault every allowed payment settles. Refused payments are submitted too and stay on the ledger as failed transactions |
| CAP-87 ML-DSA-44/65/87 guardian verification (`env.crypto().ml_dsa_*_verify`) | Live on Testnet |
| CAP-85 `ExternalRef` 1-ledger fleet lockdown and restore | Live on Testnet |
| CAP-71 delegated `agent_spend` and bounded direct `SAC.transfer` with per-delegate USD limits | Live on Testnet (Proofs #12, #13, #14) |
| CAP-84 `W...` muxed deposits and the 70/20/10 waterfall | Live on Testnet (x402 vault 100 XLM, Alpha 30 XLM, Beta 5 XLM, Gamma 5 XLM); the other 22 fleet vaults hold no funds |
| ML-DSA-65 token registry on `parsec-channel` (`pq_register_token`) | Live on Testnet |
| MPP vouchers: client-side Ed25519 signing, server-side verification, on-chain `settle_voucher` | Live; settlement is a real Testnet transaction |
| Text of the pay-per-token stream, `/api/mpp/inference` and `/api/x402/agent-service` | Written by a hosted language model for each request. If the model is unavailable or its daily budget is used up, a fixed text is returned and labelled as such |
| Payee report the agent buys (`POST /api/x402/payee-report`) | Live: the agent pays 0.05 XLM from the vault through x402 and gets current Testnet facts about an account |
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
    Channel -->|"USD cap at open / top_up"| Guard["parsec-price-guard (quorum 2 of 2)"]
    Guard --> Reflector["Reflector"]
    Guard --> RedStone["RedStone via SEP-40 adapter"]
    Agent["Bounded Agent (CAP-71 delegate)"] -->|"agent_spend, SAC.transfer or x402 from AgentHot"| Treasury
    Guardian["ML-DSA-65 Fleet Guardian"] -->|"CAP-87 + CAP-85"| Fleet["parsec-fleet-manager"]
    Fleet -->|"ExternalRef x25"| Treasury
    Fleet -->|"1-Block Freeze"| Lockdown["parsec-lockdown-wasm"]
```

## Verified Live Stellar Testnet Evidence

Deployed and verified live on Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`) by `pnpm deploy:testnet` at `2026-12-24T04:09:31Z`. The full machine-readable record is in [`deployments/testnet.json`](../deployments/testnet.json).

### Deployed Contracts & WASM Hashes
| Component | Contract ID / Sample Address | Optimized WASM Hash (size) |
|---|---|---|
| `parsec-price-guard` (Reflector + RedStone, quorum 2) | [`CB3VP6WBMG3LSOHNBEPEFPAUUAYBWTPRCEX2EJCUWZYDB74ESASJFK24`](https://stellar.expert/explorer/testnet/contract/CB3VP6WBMG3LSOHNBEPEFPAUUAYBWTPRCEX2EJCUWZYDB74ESASJFK24) | `0fc44f5f23ee9a261bd8f38312bb4bfead345a36db6f83e218bddda2dedf7c20` (16,800 B) |
| `parsec-fleet-manager` | [`CCVD3JBOY2SPSS2O2K66MMHGPC2NLPV7VHER2RSE4LJT5DRQGQNPW5KD`](https://stellar.expert/explorer/testnet/contract/CCVD3JBOY2SPSS2O2K66MMHGPC2NLPV7VHER2RSE4LJT5DRQGQNPW5KD) | `c336aa9a033971a8b8ea09d9e4d71ec5260411f7096c45a61fa3c047dcdb1cbe` (13,509 B) |
| `parsec-channel` | [`CAJ7INOVGV4UPYPVF43B32BGQ5ESI34F34CXJQVUKZMAX5SX4I4LH7E2`](https://stellar.expert/explorer/testnet/contract/CAJ7INOVGV4UPYPVF43B32BGQ5ESI34F34CXJQVUKZMAX5SX4I4LH7E2) | `3ac70b89bc1ab7323fa2e6a52fca2c0b5f57f0dd036a3db82b0deed6bc7478f0` (21,349 B) |
| `Vault Alpha` (`parsec-treasury`) | [`CDXXNHM2KQVHZXVXKPNL4JY65CYRSV6R5R34CQYYZRGKZLDEQXIFANBL`](https://stellar.expert/explorer/testnet/contract/CDXXNHM2KQVHZXVXKPNL4JY65CYRSV6R5R34CQYYZRGKZLDEQXIFANBL) | `e87b2f157c69f9ac953524016913c96aeaea51a5f0d2a23eb7b40928935e038c` (37,559 B) |
| `Vault Beta` (`parsec-treasury`) | [`CDNYTYXHE2S372724UX3AMXFOKC4QC74XOVPOLOLME672E4SJW2EXU6K`](https://stellar.expert/explorer/testnet/contract/CDNYTYXHE2S372724UX3AMXFOKC4QC74XOVPOLOLME672E4SJW2EXU6K) | same treasury WASM |
| `Vault Gamma` (`parsec-treasury`) | [`CDK6DG3GQRRAXSKA7B7DX3XZM6P64JCRFCOVF34GJBJL6WRECXCS5RBZ`](https://stellar.expert/explorer/testnet/contract/CDK6DG3GQRRAXSKA7B7DX3XZM6P64JCRFCOVF34GJBJL6WRECXCS5RBZ) | same treasury WASM |
| 22 more fleet vaults | `contracts.fleetVaults` in [`deployments/testnet.json`](../deployments/testnet.json) | same treasury WASM |
| x402 vault (`parsec-treasury`, normal `Wasm` executable) | [`CD5HKS4O55MP5DUGNGU2IUGAJ4KNQSYW64KDQJBQIBSRIPDJUULA7FBI`](https://stellar.expert/explorer/testnet/contract/CD5HKS4O55MP5DUGNGU2IUGAJ4KNQSYW64KDQJBQIBSRIPDJUULA7FBI) | same treasury WASM |
| `parsec-redstone-adapter` | [`CDS3NMORCLWNWP7JS235SJ45JCOPNAUE4WTNL5AEW4AZNGIVUTT2G63X`](https://stellar.expert/explorer/testnet/contract/CDS3NMORCLWNWP7JS235SJ45JCOPNAUE4WTNL5AEW4AZNGIVUTT2G63X) | `bbcb17a9d5df38bc4b3a5df649c9eedc537489e291a39fbc892fc8c681b8d7f5` (3,140 B) |
| `parsec-lockdown-wasm` | Standby CAP-85 emergency image | `ee0e79b04572881a088c6290760e65ab111f01fed26d19179c2e224ef3144a81` (21,482 B) |
| P30 control vault (standalone `parsec-treasury`, normal `Wasm` executable, holds no funds) | [`CBIESDUFQDF33NFIQHMXINSZZ4HGV7GYHHNAA7S2Y3JUEPH6K7RMJHHL`](https://stellar.expert/explorer/testnet/contract/CBIESDUFQDF33NFIQHMXINSZZ4HGV7GYHHNAA7S2Y3JUEPH6K7RMJHHL) | same treasury WASM |
| Separate CAP-71 agent key (public) | `GBFF37AEY5WXXVUDY56T3KL2KSATS2AA36DD57LB6K4NH6FJM35HRKBM` | - |
| Independent merchant, the allowlisted payee (public) | `GBCQLCZJXUKPCP2DK6BIV7WOROXBQDWDWW55B2ZXYZV7LZXTTFHDCGGX` | - |
| Sample `W...` sub-account (`#4021`) | `WDXXNHM2KQVHZXVXKPNL4JY65CYRSV6R5R34CQYYZRGKZLDEQXIFAAAAAAAAAAAPWVRUO` | - |

WASM sizes are the optimized outputs of `stellar contract build` (stellar 30.1.0).

### Verified Testnet Proof Transactions
| # | Proof Flow | Verified Transaction |
|---|---|---|
| 1 | `deposit_muxed` (`W... #4021`, 30 XLM -> 70/20/10 split) | [`d70cd02c...0f7bb848`](https://stellar.expert/explorer/testnet/tx/d70cd02cd57f2769664d6f6f53344bc7f40ae6b14229bfcfd31389c70f7bb848) |
| 2 | `pq_set_agent_policy` (ML-DSA-65; $1.00/tx, $5.00/day, allowlist = merchant) | [`dfd52184...86503260`](https://stellar.expert/explorer/testnet/tx/dfd52184986c83d2cd023753ea35e815ab29648d0774136b9286700f86503260) |
| 3 | `agent_spend` (0.01 XLM to the merchant, two-oracle USD cap) | [`de2f724c...d248493b`](https://stellar.expert/explorer/testnet/tx/de2f724c69a18e8af7ca5bc9e82e0a0a1072bfd64e14172c410eb539d248493b) |
| 4 | `open_channel` (`#1`, XLM SAC, SEP-40 USD cap) | [`f15d5675...d3d339dd`](https://stellar.expert/explorer/testnet/tx/f15d5675d3aa5050e838e99bcf36d5edb50018242753ab1210500b4cd3d339dd) |
| 5 | `settle_voucher` (10-token off-chain stream -> 1 on-chain tx) | [`baa8449c...953a2bb1`](https://stellar.expert/explorer/testnet/tx/baa8449c73513e50c39ca267c0783a6331d9e70582d48d48e9c64255953a2bb1) |
| 6 | `reconcile_direct_muxed_deposit` (reconciler-authorized delta -> DefaultSplit 70/20/10) | [`191cbf96...10519e79`](https://stellar.expert/explorer/testnet/tx/191cbf966cfc201b0009b261913a2c454570ecadef68e987b98dd31d10519e79) |
| 7 | `pq_withdraw` (ML-DSA-65, 0.1 XLM from `ColdPq`, `@parsec/sdk` signer) | [`ac7cf232...5c9feb18`](https://stellar.expert/explorer/testnet/tx/ac7cf232003f9515d3b3879d3695b57631ec1822bd0ca07a5646ece65c9feb18) |
| 8 | `pq_withdraw` (signed by the `parsec-recovery.html` code path, submitted with its exact `stellar contract invoke` command) | [`80d45ece...84613abd`](https://stellar.expert/explorer/testnet/tx/80d45ece17bbea817a7471f9e8f2e4eb9f10fe0a57b513240d8ad45184613abd) |
| 9 | `activate_fleet_lockdown` (ML-DSA-65, 25 vaults frozen in 1 ledger, `3,963,572` CPU) | [`9a0730a0...2f8da8e4`](https://stellar.expert/explorer/testnet/tx/9a0730a063e856f6573910b20a3a15b79204ea332ec34ed0cce000cd2f8da8e4) |
| 10 | `restore_fleet_normal` (ML-DSA-65, 25 vaults restored, `3,970,637` CPU) | [`d4c701c6...d491ab1c1d`](https://stellar.expert/explorer/testnet/tx/d4c701c617187595284a32776182f0005c2ad2909cacdacfc9ff10d491ab1c1d) |
| 11 | `CustomAccount::__check_auth` (CAP-87 ML-DSA-65 enforcing auth on CAP-85 Vault Alpha, `4,816,293` CPU) | [`0abc3cbc...021b78b4`](https://stellar.expert/explorer/testnet/tx/0abc3cbc83550fa3dbb7739c7363a5f80fc6290bafb8b74d9767a422021b78b4) |
| 12 | CAP-71 delegated `agent_spend` (Vault Alpha -> allowlisted merchant, authorized by separate CAP-71 agent key, 0.01 XLM, `12,194,382` CPU) | [`d95722ad...8d9c1313`](https://stellar.expert/explorer/testnet/tx/d95722ad4e8ffcbeb36a2317045368fcc8828ef8a04d70339fc983d88d9c1313) |
| 13 | CAP-71 delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM)` authorized by `ParsecTreasury::__check_auth` (x402 smart-account shape, `7,203,103` CPU, `AgentHot` -500,000 stroops) | [`52d4d28f...0ec3a4bb`](https://stellar.expert/explorer/testnet/tx/52d4d28fde04c4a04e0acba759c80ec8d3728308069e57ac9ee550420ec3a4bb) |
| 14 | x402 v2 payment (`exact`, `stellar:testnet`) from the x402 vault to the merchant, signed by its CAP-71 agent and settled by `@x402/stellar` (0.05 XLM, `AgentHot` -500,000 stroops) | [`90f57eb0...2eea945b7`](https://stellar.expert/explorer/testnet/tx/90f57eb07e1de67d606a3c52e6dd8977e1161f7719d4edfcf81ab5b2eea945b7) |

Supporting transactions (also in `recentTxs`): Vault Beta and Gamma `deposit_muxed` 5 XLM each ([`b1707515...`](https://stellar.expert/explorer/testnet/tx/b1707515df7b011533b32e97266bef4c22cd26ac998252765889462a9fe674fd), [`5c11f7d8...`](https://stellar.expert/explorer/testnet/tx/5c11f7d8d95b22a054476d1f761aad494d52b3ff657161ffcfa960d08aa4e4c2)), the ML-DSA-65 `parsec-channel` `pq_register_token` for XLM and USDC ([`5323a20a...`](https://stellar.expert/explorer/testnet/tx/5323a20a2f0b77f0f8c76d6fa6cbecd85eeb25ea341541274b28266e2c3efb8d), [`02731a4a...`](https://stellar.expert/explorer/testnet/tx/02731a4a263b616e7ef8283c7d5aac27b0699e3662a703b3152fc4aac21c3ecc)), the P30 control vault deploy ([`9e6ebb41...`](https://stellar.expert/explorer/testnet/tx/9e6ebb413ca036097fee5153c2df51cd1fb91940ee61a4194f25ddcbd39384e8)), and the x402 vault's funding deposit ([`a7a0a40b...`](https://stellar.expert/explorer/testnet/tx/a7a0a40bfb18628a7f84abb68683f9331a75be1a1c789d1d2d2333d6f0183e32)).

### Verified Live Measurements
- **ML-DSA-65 enforcing CPU:** `3,963,572` instructions for `activate_fleet_lockdown` and `4,816,293` for `CustomAccount::__check_auth` on Vault Alpha (about 4% of the 100M per-transaction budget, about 4.8x and 5.9x a ~820k Ed25519 baseline).
- **Delegated CAP-71 rejections (enforcing simulations with the separate agent key):** `XLM_SAC.approve` -> `#7 DelegateNotAuthorized`; transfer to a non-allowlisted recipient -> `#10 RecipientNotAllowlisted`; transfer of `AgentHot + 1 stroop` -> `#15 InsufficientBucketBalance`; transfer on an unregistered SAC -> `#7 DelegateNotAuthorized`. The host surfaces each as `Error(Auth, InvalidAction)`; the contract code is decoded from the diagnostic events.
- **Reserve timelock on the guardian path (enforcing simulations, ML-DSA-65 signature):** a transfer and an allowance that would reach into the reserve both fail with `#16 TaxReserveLocked`.
- **x402 refusals (`@x402/stellar` facilitator, live vault):** 20 XLM -> `#13 PerTxCapExceeded`; 0.05 XLM to an unlisted payee -> `#10 RecipientNotAllowlisted`. Both are also on the ledger as `FAILED` transactions: [`5eca5ef1...62725c45`](https://stellar.expert/explorer/testnet/tx/5eca5ef1d2777a1098c5a8123c064923229d7520b918b6fbe9966e2f62725c45) and [`149e83f6...7bc705f0`](https://stellar.expert/explorer/testnet/tx/149e83f65213a352a52d718e2eabcde50dbebed76d328148a503cf187bc705f0).
- **Protocol 30 controls (ledger 6,412,354):** baseline recording `XLM_SAC.approve(Vault Alpha)` FAILED (`host.0.storage.try_borrow_mut failed`); Control A on the `Wasm` control vault SUCCESS (`1,651,946` CPU, one recorded `sorobanCredentialsAddressV2` entry for the control vault); Control B `VaultAlpha.deposit_muxed` SUCCESS (`1,888,384` CPU, source-account auth) and `VaultAlpha.get_state` SUCCESS. Vault Alpha's executable is `contractExecutableExternalRef` (owner `parsec-fleet-manager`, tag `parsec-fleet-v1`); the control vault's is `contractExecutableWasm`.
- **During lockdown:** Vault Alpha `is_lockdown_image() == true`, `agent_spend` fails with `#100 LockdownError::FleetEmergencyLockdown`, a payment of the x402 vault fails with `#24 TreasuryError::FleetLockedDown`, read-only views stay available.
- **Red-team simulations:** 10,000 XLM spend -> `#13 PerTxCapExceeded`; unlisted recipient -> `#10 RecipientNotAllowlisted`; unknown feed -> `#4 GuardError::InsufficientQuorum`; vault token-symbol spoof -> `#21 InvalidAssetSymbol`; channel token-symbol spoof (USDC priced as XLM) -> `#18 ChannelError::InvalidAssetSymbol`.
- **TTL (`pnpm extend:ttl`):** 105 tracked entries (30 contract instances, 6 WASM code entries and 69 persistent data entries: buckets, totals, policies, token symbols, channel `#1` and the 25 `FleetVaultAt` registry slots) are live to at least ledger 7,467,362 (about 60 days, late February 2027), extended in 105 `ExtendFootprintTTL` transactions for 71.9 XLM of rent.

## How to Run

### Prerequisites
- `rustc 1.100.1` (`wasm32v1-none` target)
- `stellar 30.1.0`
- `node v22.14.0` and `pnpm 10.28.0`

### Environment Configuration
Copy `.env.example` to `.env` (`pnpm deploy:testnet` writes it). Secrets are only ever runtime environment variables and the gitignored `.env`.

- **Zero-secret local startup:** with `PARSEC_FEE_PAYER_SECRET` unset, the API generates an ephemeral Testnet keypair in memory, funds it through Friendbot on the first write, and logs only its public key. Read-only routes spend 0 XLM. The first message to the live agent deploys a vault for this copy, with the limits of the hosted demo; it lives until the process ends.
- **Key separation:** `PARSEC_FLEET_GUARDIAN_SEED_HEX` (fleet lockdown only; the only guardian seed a hosted API may hold), `PARSEC_VAULT_GUARDIAN_SEED_HEX` (vault custody, price guard and channel token registry; offline, local only), `PARSEC_AGENT_SECRET` (separate CAP-71 agent), `PARSEC_MERCHANT_SECRET` (independent payee; local only). `pnpm deploy:testnet` reuses existing values from a local `.env`, otherwise generates fresh ones, and pins the public guardian commitments in `deployments/testnet.json`.

- **Derived hot keys:** the API derives the channel voucher signer, the live agent key and the model gateway key from `PARSEC_FEE_PAYER_SECRET` (HKDF-SHA256, one label per role). `pnpm deploy:testnet` registers them; `pnpm register:hosted-keys` does it for an existing deployment.
- **Language model:** the API calls `services/model`, a Cloudflare Worker with a Workers AI binding and no API key. It tries three models in order and accepts only requests signed with the derived gateway key. For your own deployment, put your public key in `services/model/wrangler.jsonc`, run `npx wrangler deploy` there and set `PARSEC_MODEL_GATEWAY_URL`; or set `PARSEC_LLM_API_KEY` (OpenRouter), which is also used as a fallback after the gateway.
- **Error reports:** set `SENTRY_DSN` to receive crashes, warnings, failed API answers and browser errors in Sentry; the hosted API sends them through the same signed gateway. Request bodies, headers and IP addresses are never included.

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

pnpm deploy:testnet                          # full redeploy, 25 fleet vaults + Proofs #1 to #10, #12, #13
node scripts/prove-custom-account-auth.mjs   # Proof #11 (needs the local vault guardian seed)
node scripts/prove-x402-agent.mjs            # Proof #14: x402 payment and two refusals (--dry-run submits nothing)
node scripts/prove-p30-bug-controls.mjs      # P30 control experiments
pnpm extend:ttl                              # instances, WASM codes, live data to >= 1,050,000 ledgers; sponsor >= 5,000 XLM

pnpm verify:live     # one-command read-only verifier, exit 0 only on 100% PASS
pnpm heartbeat        # 15 read-only live guard runs -> deployments/live-runs.json
node scripts/check-hygiene.mjs
```

Current results: `cargo test --workspace` 171 Rust tests (35 channel, 22 fleet manager, 10 lockdown, 20 price guard, 3 RedStone adapter, 71 treasury, 10 types); `pnpm test` 500 TypeScript tests (140 `@parsec/sdk`, 31 `@parsec/cli`, 20 `@parsec/mcp`, 277 `@parsec/api`, 32 `@parsec/web` component tests in jsdom); `pnpm test:e2e` 24/24 checks and `pnpm verify:live` 22/22 checks (100% PASS) against the Testnet fleet.

### Single-Process Hosting (Render / Railway / Fly / VPS)
After `pnpm build`, `apps/api` serves the Mission Control UI, the JSON API and `/api/recovery-html` from one port (`PORT`, then `PARSEC_API_PORT`, default `8787`). The root `Dockerfile` builds everything into one image:

```bash
docker build -t parsec .
docker run -p 8787:8787 \
  -e PARSEC_FEE_PAYER_SECRET=<testnet-only sponsor secret> \
  -e PARSEC_FLEET_GUARDIAN_SEED_HEX=<private Testnet fleet guardian seed written to .env by pnpm deploy:testnet> \
  -e PARSEC_LLM_API_KEY=<OpenRouter key, optional fallback for the language model> \
  parsec
```

Contract IDs are read from `deployments/testnet.json`. Behind a TLS-terminating proxy the API builds absolute URLs from the real `https://` origin. `GET /api/state` sits behind a 15-second stale-while-revalidate cache (`X-Parsec-Cache: MISS | HIT | STALE`; `?fresh=1` always reads the chain).

## CLI & MCP Quickstart

```bash
parsec keygen --alg ml-dsa-65
parsec muxed CDXXNHM2KQVHZXVXKPNL4JY65CYRSV6R5R34CQYYZRGKZLDEQXIFANBL 4021
parsec decode WDXXNHM2KQVHZXVXKPNL4JY65CYRSV6R5R34CQYYZRGKZLDEQXIFAAAAAAAAAAAPWVRUO
parsec price --asset XLM
parsec discover http://127.0.0.1:8787
parsec pay http://127.0.0.1:8787/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle
parsec fleet status
```

```json
{ "mcpServers": { "parsec": { "command": "node", "args": ["<parsec-checkout>/packages/mcp/dist/index.js"], "env": { "PARSEC_API_URL": "http://127.0.0.1:8787" } } } }
```

The same 10 tools are available remotely at `POST /mcp` (`{"type": "http", "url": "<origin>/mcp"}`). `parsec_execute_agent_spend` is the only tool that can submit a transaction (`readOnlyHint: false`). `pnpm demo:mcp` runs a real MCP client against the built server.

## Appendix: Integrations

- **Remote MCP over HTTP (`POST /mcp`, `GET /mcp`):** stateless Streamable HTTP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`). Errors: `-32700`, `-32600`, `-32601`, `-32602`.
  ```bash
  curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```
- **Agent discovery:** `GET /llms.txt`, `GET /skill.md`, `GET /.well-known/parsec.json` (contracts, MCP catalog, MPP pricing, endpoints), `GET /api/audit-log` and `/api/audit-log.csv` (the 14 deployment proofs, session events and recent RPC events). The MCP catalog, CLI help and well-known document come from one shared catalog in `@parsec/sdk`.
- **Signed webhooks:** blocked spends (`policy.cap_exceeded`, `policy.recipient_not_allowlisted`), red-team blocks and fleet lockdown / restore emit events signed with `X-Parsec-Signature-256: sha256=<HMAC-SHA256>` (`PARSEC_WEBHOOK_SECRET` or a per-process key). Routes: `GET /api/webhooks/events`, `POST /api/webhooks/verify`, `POST /api/webhooks/test`.
- **Live stats and heartbeat:** `pnpm heartbeat` appends SHA-256 fingerprinted read-only guard runs to [`deployments/live-runs.json`](../deployments/live-runs.json) (8 checks per run, including the pinned guardian commitments). `GET /api/stats` (SHA-256 sealed), `POST /api/stats/check`, `GET /api/snapshot`; `/?view=stats` re-derives the hash in the browser. The committed log holds 30 runs, all 8/8 PASS; the latest 15 ran against the current fleet at ledgers 6,401,325 to 6,401,343 (XLM $0.1141, USDC $0.9998).
- **Mission Control extras:** CAP-84 Sub-Account Studio (W... encoder, decoder, QR, 70/20/10 preview), Plain / Technical modes (`?mode=plain|technical`), Fleet Exposure & Rent Savings Calculator, in-browser ML-DSA benchmark and Policy Builder (ML-DSA loaded on demand).
- **Telegram bot and Mini App (optional):** `POST /api/telegram/webhook` is a read-only bot (`/start`, `/help`, `/fleet`, `/check <amount>`, `/stats`, `/proofs`, inline buttons) and the Mini App is the SPA at `/?tg=1` with a self-hosted bridge (no CDN script). `PARSEC_TELEGRAM_BOT_TOKEN` and `PARSEC_TELEGRAM_WEBHOOK_SECRET` are optional; without a token the webhook runs as a dry run that returns the reply in JSON. `GET /api/telegram/status` reports the configuration as booleans.
- **Security headers:** the SPA sends `default-src 'self'; script-src 'self'; ...; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`; the offline recovery signer (`/recovery`, `/api/recovery-html`) sends `X-Frame-Options: DENY` and a hash-pinned `default-src 'none'` policy.

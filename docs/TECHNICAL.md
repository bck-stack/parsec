# Parsec Technical Reference

[Back to the README](../README.md)

Parsec is a post-quantum (ML-DSA) treasury built natively on Stellar Protocol 30 ("Bell"). Every deposit is split 70/20/10 into a Cold PQ vault, a Time-Locked Reserve and an Agent Hot wallet, and an AI agent can only ever spend from Agent Hot, within a guardian-signed USD policy, whether it calls the vault or pays straight from it as a smart account. Parsec vaults pay standard x402 v2 resources with the published `@x402/stellar` client and any facilitator (Proof #14). A Stellar-native HTTP 402 voucher channel inspired by MPP covers per-token streams; that channel is not wire-compatible with `@stellar/mpp`.

## The Four Core Pieces

### 1. AI Agent Treasury Firewall
- Every `deposit_muxed` into a CAP-84 `W...` sub-account is partitioned on-chain: `ColdPq` 70%, Time-Locked Reserve 20% (`Bucket::TaxReserve`, locked until `tax_unlock_timestamp`), `AgentHot` 10%.
- **Accounting scope:** the 70/20/10 balances (`BucketBalance(Bucket, Address)`, keyed by bucket and token) are vault-wide, so every `W...` sub-account of a vault shares the same `ColdPq`, Time-Locked Reserve and `AgentHot` buckets. `SubAccountTotal(muxed_id, token)` tracks the cumulative deposits credited to each `W...` sub-account ID, which attributes deposits to customers, invoices or agents without deploying per-customer contracts. This is deposit attribution, not per-tenant bucket isolation; tenants that need separate balances need separate vaults.
- An agent key is bounded by its guardian-signed `AgentPolicy`: a per-transaction USD cap, a USD cap per rolling 24 hours, a cooldown (`min_interval_secs`), a recipient allowlist and an expiry, all priced through `parsec-price-guard`. The guard needs both live sources, Reflector and RedStone (through the `parsec-redstone-adapter` SEP-40 contract), takes their median, applies a staleness window per source and rejects prices more than 5% apart. Its configuration is owned by an ML-DSA guardian, not by an admin account.
- **A leaked agent key is bounded, not unlimited:** each payment must fit the per-tx cap ($1.00 on Vault Alpha), all payments of any 24 hours together must fit the daily cap ($5.00), payments must respect the cooldown, every recipient must be on the allowlist (one independent merchant account), and no payment can ever take more than the `AgentHot` bucket holds (10% of deposits). `ColdPq` and the Time-Locked Reserve are reachable only with the ML-DSA vault custody guardian.

### 2. CAP-71 Smart-Account Spend Limits (including direct `SAC.transfer`)
- `ParsecTreasury::__check_auth` is a CAP-71 custom account. With an ML-DSA guardian signature it authorizes any call, but every transfer, burn or allowance is still charged to the vault buckets and none can touch the reserve before its unlock time (`#16 TaxReserveLocked`). With a list of `{public_key, signature}` maps, the format of every Stellar account, an agent signs with its own Ed25519 key; the guardian allows this per agent (`AgentPolicy.key_signs`) and the vault verifies the signature itself. With no signature it takes the CAP-71 delegated path. Both end in the same checks: every signing delegate must be registered, unrevoked, unexpired, allowlist every recipient, and fit its own per-tx cap, daily cap and cooldown (`AgentSpendWindow(delegate)`). Spends are summed per clock hour; the hour of a spend and the 24 hours after it count, so no 24 hours can hold more than the cap, whenever they start.
- An agent can authorize exactly two context shapes, whichever way it signs: `Vault.agent_spend(agent = vault, ...)`, and a **bounded direct `transfer(from = vault, to, amount)` on a guardian-registered SAC** (`DataKey::TokenSymbol(token)`, exactly 3 arguments, `amount > 0`, `to` as `Address` or `MuxedAddress`). This is the call an x402 payment makes, so a Parsec vault pays x402 v2 resources with `@x402/stellar` 2.35.0. **Proof #14** is such a payment: the vault agent signs with its own key, and the package's facilitator verifies and settles it without any change. The public facilitator of x402.org settled a second one, because the signed entry has the same form as that of an ordinary account. The x402 vault runs the treasury WASM as a normal `Wasm` executable, because the client simulates in recording mode and the `ExternalRef` fleet vaults hit the Protocol 30 host bug in Section 5. `@stellar/mpp` 0.7.1 accepts only keypair payers, so a contract account cannot use it yet.
- **Firewall invariant:** for a direct `SAC.transfer`, `__check_auth` itself debits `AgentHot` and `TotalTracked` before the token contract moves the funds, and fails with `InsufficientBucketBalance` (#15) when `AgentHot` is short. `ColdPq` and the Time-Locked Reserve stay untouchable through this path too. `agent_spend` contexts are not debited in `__check_auth` (no double debit).
- `approve`, `transfer_from`, `burn`, transfers from any other address, unregistered contracts, `pq_*` calls and contract creation fail with `DelegateNotAuthorized` (#7).
- **One payment over the limit:** `pq_approve_payment(agent, token, to, amount, expires, nonce, pq_sig)` lets one exact payment pass the dollar limits, the cooldown and the allowlist. It is used up by that payment, and the bucket and freeze checks still apply. Direct transfers to `W...` payees can be limited to registered IDs (`pq_set_payee_ids`).
- **Any decimals:** the vault reads `decimals()` of a token when the guardian registers it, so an 18-decimal token is priced as correctly as XLM.
- Live on Testnet: **Proof #12** (delegated `agent_spend`) and **Proof #13** (delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM)`, `AgentHot` 29,800,000 -> 29,300,000 stroops, `ColdPq` and the reserve unchanged) and **Proof #14** (x402, `AgentHot` 100,000,000 -> 99,500,000), all signed by a **separate Testnet agent key** that is not the fee payer. The same x402 flow with 20 XLM is refused with `#13 PerTxCapExceeded`, and with an unlisted payee with `#10 RecipientNotAllowlisted`.
- **Live agent:** a language model holds that agent key on the site and its prompt contains no spending rules. Visitors write its instructions; each payment it attempts goes through `__check_auth` (`GET /api/agent`, `POST /api/agent/run`). A refused payment is submitted as well: `__check_auth` returns the same error inside a real transaction, which the ledger keeps as `FAILED`. A failed simulation does not say which ledger entries the check reads, so the API takes them from the last payment of that vault that passed (`apps/api/src/refusal.ts`).

### 3. 1-Ledger Post-Quantum Fleet Lockdown
- Vault Alpha, Beta, Gamma and 22 more are CAP-85 `ExternalRef` vaults of `parsec-fleet-manager`. One ML-DSA-65 signature (`activate_fleet_lockdown`) repoints the shared reference to `parsec-lockdown-wasm` and freezes all 25 vaults in one ledger. The cost does not grow with the fleet: `3,963,646` CPU instructions with 3 vaults and `3,963,646` with 25. Every classical and agent entry point then fails with `LockdownError #100`, while `pq_withdraw` and `pq_detach_from_fleet` keep working.
- The x402 vault keeps its own code instead of the shared reference, so it asks `parsec-fleet-manager.is_lockdown_active()` before every agent payment. During a freeze it answers `#24 FleetLockedDown`, and also when the fleet manager cannot be read.
- **The fleet guardian cannot directly withdraw funds:** it is a separate key from the vault custody guardian, and no fleet-manager entry point moves tokens. Any normal fleet upgrade it proposes waits behind a 14-day timelock (1,209,600 s) and emits an explicit on-chain `FleetUpgradeProposed` event, so the offline custody guardian of any vault can detach that vault with `pq_detach_from_fleet` before the upgrade can execute. `execute_fleet_upgrade` also fails with `FleetError #7 LockdownActive` during a lockdown; only the guardian-signed `restore_fleet_normal` lifts it.

### 4. One Switch for Every Account of an Owner
- `parsec-kill-switch` holds one ML-DSA guardian and one flag. `pq_freeze_all` and `pq_resume_all` turn it. It holds no funds and can only say no.
- A Parsec vault names a switch in its constructor or with `pq_set_fleet` and asks `is_lockdown_active()` before every agent payment (`#24 FleetLockedDown`; no answer counts as frozen).
- The same contract implements the `Policy` trait of OpenZeppelin's `stellar-accounts`. An account attaches it to the rule its agent signs under and gets `SwitchError::Frozen` (#4) while the switch is off. If it is the rule's only policy, it asks for every signer of the rule, so attaching it never lowers who has to sign.
- `parsec-batch` runs deployments and calls in one transaction. With it the page opens a switch, a wallet, four guardian orders and two deposits at once ([one example](https://stellar.expert/explorer/testnet/tx/9852a2a5f80eb888a19567fc1bff4c169c07da06cf6fc74165d37eb0328f9fee)). Every call keeps the signature check of the contract it goes to.
- **Proof #16:** one signature stopped two Parsec wallets and the example multisig account of `stellar-contracts` at `bb10b0a`, built without any change (`scripts/fixtures/oz/source.json`).

### 5. Working Around a Protocol 30 Host Bug
- Recording-mode simulation of any call that Vault Alpha must authorize fails inside the host: `HostError: Error(Context, InternalError)`, diagnostic `host.0.storage.try_borrow_mut failed`.
- `scripts/prove-p30-bug-controls.mjs` isolates the cause on live Testnet ([`deployments/p30-bug-controls.json`](../deployments/p30-bug-controls.json)): the same `XLM_SAC.approve` recorded against a standalone `parsec-treasury` deployed as a normal `Wasm` executable **succeeds** (Control A), and the `ExternalRef` Vault Alpha itself executes `deposit_muxed` (a `G...` account authorizes) and `get_state` in recording mode **successfully** (Control B). The failure needs both an `ExternalRef` executable and that contract authorizing itself as a CustomAccount.
- The host fix is [stellar/rs-soroban-env#1783](https://github.com/stellar/rs-soroban-env/pull/1783), merged on 15 December 2026: the storage borrow stayed open while the Wasm behind the reference was loaded. As of 23 December the public Testnet RPC runs `30.0.1` (built 11 November) without it. When it is upgraded, `ExternalRef` vaults can use recording-mode clients too, and the live checks accept both results.
- Workaround: build the `SorobanAuthorizationEntry` explicitly, sign it (ML-DSA-65 or a CAP-71 delegate) and simulate in enforcing mode. `POST /api/demo/verify-p30-auth` re-checks the recorded proof and the RPC behaviour live.

## Post-Quantum vs Classical Key Roles

| Role | Algorithm | Where it lives | What it can do |
|---|---|---|---|
| Vault custody guardian (all fleet vaults and the x402 vault, `parsec-price-guard`, `parsec-channel` token registry and channel guardian) | ML-DSA-65 (CAP-87), stored on-chain as a 36-byte commitment | Offline, local `.env` only (`PARSEC_VAULT_GUARDIAN_SEED_HEX`); never on the hosted API or in CI | `pq_withdraw` (any bucket), `pq_set_agent_policy`, `pq_register_token` (vaults and channel), `pq_set_reconciler`, `pq_rotate_guardian`, `pq_detach_from_fleet`, `__check_auth` with a PQ signature, channel `pq_freeze_channel` / `pq_reclaim_after_wait` |
| Fleet lockdown guardian (`parsec-fleet-manager`) | ML-DSA-65 | Hosted API may hold it (`PARSEC_FLEET_GUARDIAN_SEED_HEX`) for the shared demo | `activate_fleet_lockdown`, `restore_fleet_normal`, `deploy_fleet_vault`, propose a timelocked upgrade. Cannot move funds |
| CAP-71 delegated agent (Testnet) | Ed25519 `G...` | Local `.env` (`PARSEC_AGENT_SECRET`); separate from the fee payer | Delegated `agent_spend` and bounded direct `SAC.transfer` from `AgentHot`, within its own `AgentPolicy` (Proofs #12, #13); signs x402 payments with the same key (Proof #14) |
| Hosted live agent | Ed25519 `G...` | Hosted API, derived from its server secret (HKDF-SHA256, `apps/api/src/server-keys.ts`) | The same bounded `SAC.transfer`, registered on the x402 vault only ($1/tx, $5/day, merchant-only allowlist) |
| Hosted demo agent and fee payer / sponsor | Ed25519 `G...` | Hosted API (`PARSEC_FEE_PAYER_SECRET`) | Pays fees (Stellar Stage-1 envelope), relays writes, is the registered reconciler, and is the policy-bound agent of the live `agent_spend` demo ($1/tx, $5/day, merchant-only allowlist) |
| MPP channel voucher signer | Ed25519 | Private on the API, derived from its server secret. Visitors sign with a throwaway session key made in their browser | Signs vouchers that can only pay the recipient fixed at `open_channel` |

The outer Stellar transaction envelope is always classical Ed25519 (Stage 1); post-quantum checks run inside Soroban.

## Quick Start (2 minutes, 0 setup)

1. Open https://parsec-treasury.onrender.com and write to the agent, or press `Overpay 20 XLM`. The model signs the payment and the vault refuses it with `#13`. `Buy one API call` settles 0.05 XLM on Testnet with an explorer link.
2. `All tools`, tab 4, press `Stream up to 40 Tokens`, then `Settle On-Chain`: your browser signs the vouchers with a session key, the API verifies each one, and `settle_voucher` + `reconcile_direct_muxed_deposit` land on Testnet. If earlier visitors left less than 1 XLM in channel `#1`, the API first submits a 5 XLM sponsor `top_up`, sized to stay under the channel's USD cap.
3. `Create my own wallet` on the first screen, or tab 3 under `All tools` to pick the dollar caps and the payees first: the browser generates an ML-DSA-65 guardian, and one transaction opens your kill switch and a vault with 20 test XLM and 0.5 test USDC (3 per hour and address). The live agent then pays from it. `Stop all my agents`, `Freeze only this wallet`, `Approve just this one`, `Sign new limits` and `Take the savings out` are guardian signatures made in your browser and checked by the contract.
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
6. `All tools`, tab 2: `Lock All 25 Vaults (1 Ledger)`, then `Restore Normal Fleet` (the API signs only these two actions with its server-held fleet guardian key and auto-restores after 60 s). A second demo lockdown while the fleet is locked returns `409 FleetAlreadyLocked` and never moves the restore time, and a demo re-lock within 30 seconds of a restore returns `429 LockdownCooldownActive`, so one visitor cannot keep the shared fleet frozen. While the fleet is locked, every tab shows a calm lockdown banner with the countdown, so `#100` never looks like a broken app.
7. Proof Ledger: press `Verify Live Proof on Testnet`. Rows are `PASS`, `SKIPPED` (the fresh enforcing simulation needs the offline vault guardian, which never runs on the hosted API) or `FAIL`; the recorded Testnet tx, the guardian commitment and the recording-mode behaviour are checked live. With a clone, `pnpm install && pnpm build && pnpm verify:live` runs the full read-only scorecard.

## What Is Live On-Chain vs What Is Simulated

| Piece | Status |
|---|---|
| 8 Soroban contracts, 31 live instances (`parsec-treasury` x25 fleet vaults and 1 x402 vault, `parsec-price-guard`, `parsec-redstone-adapter`, `parsec-fleet-manager`, `parsec-channel`, `parsec-batch`), one `parsec-kill-switch` per owner, and the `parsec-lockdown-wasm` standby image | Live on Stellar Testnet |
| `XLM/USD` and `USDC/USD` from Reflector and RedStone through `parsec-price-guard`, quorum 2 of 2 | Live reads on Testnet |
| x402 v2 payment from a vault through `@x402/stellar` | Live on Testnet (Proof #14) |
| Live agent (`POST /api/agent/run`) | A hosted language model decides what to pay or buy; allowed payments up to 0.2 XLM settle on Testnet from the shared vault, larger allowed ones stop after the enforcing simulation; from your own vault every allowed payment settles. Refused payments are submitted too and stay on the ledger as failed transactions |
| CAP-87 ML-DSA-44/65/87 guardian verification (`env.crypto().ml_dsa_*_verify`) | Live on Testnet |
| CAP-85 `ExternalRef` 1-ledger fleet lockdown and restore | Live on Testnet |
| CAP-71 delegated `agent_spend` and bounded direct `SAC.transfer` with per-delegate USD limits | Live on Testnet (Proofs #12, #13) |
| Agent signatures in the ordinary Stellar account format (`AgentPolicy.key_signs`), accepted by stock x402 clients and facilitators | Live on Testnet (Proof #14) |
| One signature that stops Parsec wallets and an OpenZeppelin account (`parsec-kill-switch`) | Live on Testnet (Proof #16) |
| Purchases from x402 sellers run by other companies, in test USDC, through their own facilitators | Live on Testnet (Proof #17); the agent on the page does it with `buy_xlm_price` |
| Eight agent keys that pay from eight fleet wallets at the same moment and are stopped by one order (`POST /api/fleet/agents/run`) | Live on Testnet (Proof #15). A run lasts 60 s. The answer lists every payment and refusal with its ledger (`marks`), and the first screen draws the run from it. The run it replays before that is `apps/web/src/recorded-run.json`, recorded with `scripts/prove-fleet-freeze.mjs --replay` |
| Your own agent on your own vault (`/parsec-mcp.tgz` or stock x402 code) | Live on Testnet. The key is made in your browser and registered with your guardian signature |
| CAP-84 `W...` muxed deposits and the 70/20/10 waterfall | Live on Testnet (x402 vault 100 XLM and 10 USDC, Alpha 30 XLM, Beta 5 XLM, Gamma 5 XLM, fleet vaults #4 to #11 40 XLM each); the other 14 fleet vaults hold no funds |
| ML-DSA-65 token registry on `parsec-channel` (`pq_register_token`) | Live on Testnet |
| MPP vouchers: client-side Ed25519 signing, server-side verification, on-chain `settle_voucher` | Live; settlement is a real Testnet transaction |
| Text of the pay-per-token stream, `/api/mpp/inference` and `/api/x402/agent-service` | Written by a hosted language model for each request. If the model is unavailable or its daily budget is used up, a fixed text is returned and labelled as such |
| Payee report the agent buys (`POST /api/x402/payee-report`) | Live: the agent pays 0.05 XLM from the vault through x402 and gets current Testnet facts about an account |
| Shared demo lockdown / restore | Signed by the server-held fleet guardian (`fleet_lock` / `fleet_rest` only), auto-restored after 60 s; a repeat lockdown gets `409`, a re-lock within 30 seconds of a restore gets `429` |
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
    Agent["Bounded agent (own key or CAP-71 delegate)"] -->|"agent_spend, SAC.transfer or x402 from AgentHot"| Treasury
    Guardian["ML-DSA-65 Fleet Guardian"] -->|"CAP-87 + CAP-85"| Fleet["parsec-fleet-manager"]
    Fleet -->|"ExternalRef x25"| Treasury
    Fleet -->|"1-Block Freeze"| Lockdown["parsec-lockdown-wasm"]
```

## Verified Live Stellar Testnet Evidence

Deployed and verified live on Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`) by `pnpm deploy:testnet` at `2026-12-24T14:25:58Z`. The full machine-readable record is in [`deployments/testnet.json`](../deployments/testnet.json).

### Deployed Contracts & WASM Hashes
| Component | Contract ID / Sample Address | Optimized WASM Hash (size) |
|---|---|---|
| `parsec-price-guard` (Reflector + RedStone, quorum 2) | [`CANRWFD5IN5KNCKMJZ73AJMJYXAFPNYYIGVJFYDDRA5XRWLQN67U3AZA`](https://stellar.expert/explorer/testnet/contract/CANRWFD5IN5KNCKMJZ73AJMJYXAFPNYYIGVJFYDDRA5XRWLQN67U3AZA) | `48c5d51f91f9f9210cd9a1d6e193819381c4a92513f6ecabdb53fc4321591d71` (16,800 B) |
| `parsec-fleet-manager` | [`CAC4CEELKB4FTJ7FLEONPNHONE5MRI2ZYFD63U2MAGHSAWINX7WVKRDQ`](https://stellar.expert/explorer/testnet/contract/CAC4CEELKB4FTJ7FLEONPNHONE5MRI2ZYFD63U2MAGHSAWINX7WVKRDQ) | `3e01f55583594119052984aa45968eee0feadf3b1c3c35f27a0c6908cac97101` (13,509 B) |
| `parsec-channel` | [`CDDOQZ4LKU7PJWG3N7ZZ24LVM463WOWL4EHKU3UA62CGVI7UC2ZHS2HC`](https://stellar.expert/explorer/testnet/contract/CDDOQZ4LKU7PJWG3N7ZZ24LVM463WOWL4EHKU3UA62CGVI7UC2ZHS2HC) | `6ea8291e6a821075ae7043671e83b59873c24d4816046e8e0b3016a899fcd9e3` (21,345 B) |
| `Vault Alpha` (`parsec-treasury`) | [`CDFKIJWOKXCGZPVFUWOGLLNP3HAMRESYVD3UYNW7UEDC6VKHBH7B6UVN`](https://stellar.expert/explorer/testnet/contract/CDFKIJWOKXCGZPVFUWOGLLNP3HAMRESYVD3UYNW7UEDC6VKHBH7B6UVN) | `7304556c3572f711b7e8aed5a7c4184760b7ad7a9918ba02ed9a5c4c053e372e` (47,021 B) |
| `Vault Beta` (`parsec-treasury`) | [`CAXT3BYN4ZQTVUE7SZB3G2FAS4CR7U6MEEFJEKJYAZIPTNEA57W5WI3B`](https://stellar.expert/explorer/testnet/contract/CAXT3BYN4ZQTVUE7SZB3G2FAS4CR7U6MEEFJEKJYAZIPTNEA57W5WI3B) | same treasury WASM |
| `Vault Gamma` (`parsec-treasury`) | [`CAHSIFRDCLYPTON3HONW4NVAL7XNXBZYQ7S7S6GIMZO4NZXQZQ353OGN`](https://stellar.expert/explorer/testnet/contract/CAHSIFRDCLYPTON3HONW4NVAL7XNXBZYQ7S7S6GIMZO4NZXQZQ353OGN) | same treasury WASM |
| 22 more fleet vaults | `contracts.fleetVaults` in [`deployments/testnet.json`](../deployments/testnet.json) | same treasury WASM |
| x402 vault (`parsec-treasury`, normal `Wasm` executable) | [`CDDYKMPWSVDV2ZEEYCHLSEWPC2NB6NQX5Z2VZN25X2J6NY5YDILH6Y7E`](https://stellar.expert/explorer/testnet/contract/CDDYKMPWSVDV2ZEEYCHLSEWPC2NB6NQX5Z2VZN25X2J6NY5YDILH6Y7E) | same treasury WASM |
| `parsec-redstone-adapter` | [`CBMHUHI3QNFXKUQ6OQKK2WHCFFQI52FSIS2ZW4MYPA6OCIE4CZQOQEGI`](https://stellar.expert/explorer/testnet/contract/CBMHUHI3QNFXKUQ6OQKK2WHCFFQI52FSIS2ZW4MYPA6OCIE4CZQOQEGI) | `bbcb17a9d5df38bc4b3a5df649c9eedc537489e291a39fbc892fc8c681b8d7f5` (3,140 B) |
| `parsec-lockdown-wasm` | Standby CAP-85 emergency image | `b3bb09427a39fe4e17aadb12a2fea60f695d22066c52b434ff8a47e5fcef7c6d` (21,771 B) |
| `parsec-batch` | [`CA7I574TQPR2F5KPAVA4ZGMPPEXMGYHDUDY2HZIW2CS4DMFGLYY7OJHT`](https://stellar.expert/explorer/testnet/contract/CA7I574TQPR2F5KPAVA4ZGMPPEXMGYHDUDY2HZIW2CS4DMFGLYY7OJHT) | `1797d9d3a52e338199eb9bf46f37e9a90d63bf19392ab31245adec8fa9ae4323` (1,441 B) |
| `parsec-kill-switch` (one per owner; this one is of Proof #16) | [`CDSUG5QEF5U25SRYVW7DX6DSLOYPLKWKYYFSPIQRIHVL72YR6LUWSMRN`](https://stellar.expert/explorer/testnet/contract/CDSUG5QEF5U25SRYVW7DX6DSLOYPLKWKYYFSPIQRIHVL72YR6LUWSMRN) | `980c58732b9620fc294b378f3d0eeae669b8241c4750fb3b5a68b72219cd022a` (15,633 B) |
| P30 control vault (standalone `parsec-treasury`, normal `Wasm` executable, holds no funds) | [`CCK54XTLSVMTMDNUHHJQF2UQIRN5H3VX4PGY6UG4RH35XQ5T7L7DWDZO`](https://stellar.expert/explorer/testnet/contract/CCK54XTLSVMTMDNUHHJQF2UQIRN5H3VX4PGY6UG4RH35XQ5T7L7DWDZO) | same treasury WASM |
| Separate CAP-71 agent key (public) | `GBFF37AEY5WXXVUDY56T3KL2KSATS2AA36DD57LB6K4NH6FJM35HRKBM` | - |
| Independent merchant, the allowlisted payee (public) | `GBCQLCZJXUKPCP2DK6BIV7WOROXBQDWDWW55B2ZXYZV7LZXTTFHDCGGX` | - |
| Sample `W...` sub-account (`#4021`) | `WDFKIJWOKXCGZPVFUWOGLLNP3HAMRESYVD3UYNW7UEDC6VKHBH7B6AAAAAAAAAAPWULCQ` | - |

WASM sizes are the optimized outputs of `stellar contract build` (stellar 30.1.0).

### Verified Testnet Proof Transactions
| # | Proof Flow | Verified Transaction |
|---|---|---|
| 1 | `deposit_muxed` (`W... #4021`, 30 XLM -> 70/20/10 split) | [`bc9f4f84...9a5ee58e`](https://stellar.expert/explorer/testnet/tx/bc9f4f84d438fd1e25b862ab19bcdf7d54c6ac5a1770fb09c00d9cac9a5ee58e) |
| 2 | `pq_set_agent_policy` (ML-DSA-65; $1.00/tx, $5.00/day, allowlist = merchant) | [`4c51af43...9ad66f18`](https://stellar.expert/explorer/testnet/tx/4c51af43b567d905eefb3ae147f898f684f7658bd26a657d5786dc5c9ad66f18) |
| 3 | `agent_spend` (0.01 XLM to the merchant, two-oracle USD cap) | [`cdf29e22...94bbb857`](https://stellar.expert/explorer/testnet/tx/cdf29e22aee15ef0eba3df31c570820ea25b748b285b729f8c2e9ff494bbb857) |
| 4 | `open_channel` (`#1`, XLM SAC, SEP-40 USD cap) | [`6a387dfc...41624963`](https://stellar.expert/explorer/testnet/tx/6a387dfc79823af3a7be12732a6a880e8d5d8e749f8c49d8437d319941624963) |
| 5 | `settle_voucher` (10-token off-chain stream -> 1 on-chain tx) | [`c55ddf82...fc0e9481`](https://stellar.expert/explorer/testnet/tx/c55ddf82d8a075b8c7819e0b7dfd675b19b8f0482d66f29f2699ee62fc0e9481) |
| 6 | `reconcile_direct_muxed_deposit` (reconciler-authorized delta -> DefaultSplit 70/20/10) | [`e4eac281...12eab3f3`](https://stellar.expert/explorer/testnet/tx/e4eac281f35a1f78f3fdc9dfd4675e48bfe2d5d7b6242a2183c2958212eab3f3) |
| 7 | `pq_withdraw` (ML-DSA-65, 0.1 XLM from `ColdPq`, `@parsec/sdk` signer) | [`68b4337b...2aa1c8c5`](https://stellar.expert/explorer/testnet/tx/68b4337b648a48ccc687a8eeea33884ac7ab97e0087741ff9d11eb262aa1c8c5) |
| 8 | `pq_withdraw` (signed by the `parsec-recovery.html` code path, submitted with its exact `stellar contract invoke` command) | [`b6972a88...921d9862`](https://stellar.expert/explorer/testnet/tx/b6972a881db93e1bb3a2bc5e49352650dfcd616a06c562f181c08dbb921d9862) |
| 9 | `activate_fleet_lockdown` (ML-DSA-65, 25 vaults frozen in 1 ledger, `3,963,646` CPU) | [`01cfea7d...328a5868`](https://stellar.expert/explorer/testnet/tx/01cfea7d39d5404621073dcac8587b39696c29be6c04ceaa717b0b8b328a5868) |
| 10 | `restore_fleet_normal` (ML-DSA-65, 25 vaults restored, `3,973,098` CPU) | [`25037b8c...2e60eafc15`](https://stellar.expert/explorer/testnet/tx/25037b8c667bd3b9de290a2406d87d4ccc8b13ac839001f7856d602e60eafc15) |
| 11 | `CustomAccount::__check_auth` (CAP-87 ML-DSA-65 enforcing auth on CAP-85 Vault Alpha, `4,881,171` CPU) | [`348a4b05...77a965ec`](https://stellar.expert/explorer/testnet/tx/348a4b05a508e46d8e88546ec298bc6b51cf42f6a558072da9dda56177a965ec) |
| 12 | CAP-71 delegated `agent_spend` (Vault Alpha -> allowlisted merchant, authorized by separate CAP-71 agent key, 0.01 XLM, `13,024,143` CPU) | [`78c02240...1f5b086c`](https://stellar.expert/explorer/testnet/tx/78c02240230fd8ae7e809858592bac47a69df42eebe7373a70cc6b6b1f5b086c) |
| 13 | CAP-71 delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM)` authorized by `ParsecTreasury::__check_auth` (x402 smart-account shape, `7,648,736` CPU, `AgentHot` -500,000 stroops) | [`8244cd4e...34f3817b`](https://stellar.expert/explorer/testnet/tx/8244cd4e7023499cb0b7655fd3995b2fd717e0b0d732dfb2f0aeaef234f3817b) |
| 14 | x402 v2 payment (`exact`, `stellar:testnet`) from the x402 vault to the merchant, signed by its agent key and settled by `@x402/stellar` (0.05 XLM, `AgentHot` -500,000 stroops); the public facilitator at `x402.org` settled the same kind of payment in [`01c9399e...1ae33f5e`](https://stellar.expert/explorer/testnet/tx/01c9399ece463d304b1412db7e889919cd2612b297ddcc1443d7b4261ae33f5e) | [`3703d358...51ad32610`](https://stellar.expert/explorer/testnet/tx/3703d358296d88103345531afacce3d8463cf6a5d463c21f5f1428d51ad32610) |
| 15 | Fleet freeze while 8 agent keys pay from 8 fleet vaults: 15 payments, the last in ledger 6,419,817, `activate_fleet_lockdown` in ledger 6,419,817, then every one refused with `#100`, 1 of them by a transaction already on its way ([`6534ba1f...96a61207`](https://stellar.expert/explorer/testnet/tx/6534ba1f5f360ee5b68c97cee77f6e31046e418abbc605270b360d2496a61207)) | [`1a2da3cb...ed158e89`](https://stellar.expert/explorer/testnet/tx/1a2da3cb5383ca39a0a63de23c8679bc05c1fccfc69ba7c61182b482ed158e89) |
| 16 | `pq_freeze_all` (ML-DSA-65): two Parsec wallets and an OpenZeppelin smart account paid, one signature, then all three were refused on the ledger ([`f7a161dc...027aa235`](https://stellar.expert/explorer/testnet/tx/f7a161dc0d8f868e7df67c561c08db751ce958dc766193d3ad2b8017027aa235), [`6dcb51e4...45e12d16`](https://stellar.expert/explorer/testnet/tx/6dcb51e41c3dead633b4de0321f916348395b8188e7028b8096ec08c45e12d16), [`59987ec0...a3719ba4`](https://stellar.expert/explorer/testnet/tx/59987ec07b795291ca1eaa1210e20f41597dd769bbb4af8126e8b177a3719ba4)); after `pq_resume_all` ([`3b0d5ba5...47e41d39`](https://stellar.expert/explorer/testnet/tx/3b0d5ba5182d11ab912169ee5cebb8d6515fdbd25797ae3f8061a9b547e41d39)) the OpenZeppelin account paid again ([`eaf1364f...d8e79a5f`](https://stellar.expert/explorer/testnet/tx/eaf1364f68461d69e0f7f7e21e027e92b67bb64ac9f8a3c5a6a484acd8e79a5f)) | [`0cd8b9dd...73f0b00b`](https://stellar.expert/explorer/testnet/tx/0cd8b9ddd7448c6ae7a293c50422ecb52986856337ccddb16248f56273f0b00b) |
| 17 | x402 purchases in test USDC from sellers run by other companies, each settled by the seller's own facilitator: 0.001 USDC to SorobanScan, 0.05 USDC to Qustody ([`8f2c5d17...2e10d470`](https://stellar.expert/explorer/testnet/tx/8f2c5d17228b6f24ccd62cee424acd5c9f98248cd37fe9401786f8462e10d470)) | [`e2f0327b...282dc2da`](https://stellar.expert/explorer/testnet/tx/e2f0327b459c5331bca182706a023e3db818b7b781f2dd5ef99cb03c282dc2da) |

Supporting transactions (also in `recentTxs`): Vault Beta and Gamma `deposit_muxed` 5 XLM each ([`e7f2f55a...`](https://stellar.expert/explorer/testnet/tx/e7f2f55af6b45cafe3d438878d4b27dd31e30b81dd8f1f8ef7edd15c65223bf3), [`f3f97722...`](https://stellar.expert/explorer/testnet/tx/f3f97722f56733e5a2da6a606ff301f3880193fd4e7e5020a4b1f7f3d6fef84e)), the ML-DSA-65 `parsec-channel` `pq_register_token` for XLM and USDC ([`6cc856ab...`](https://stellar.expert/explorer/testnet/tx/6cc856ab2d9dd870eb33ac1880fef7e29965c3f302a629d40b351262e2171547), [`8fe30bba...`](https://stellar.expert/explorer/testnet/tx/8fe30bbaccfc9727a0ad5273f67d524e753157409de91b2567046471a5b411db)), the P30 control vault deploy ([`df4dfeb8...`](https://stellar.expert/explorer/testnet/tx/df4dfeb844de335f4daad9fe01297665b2268f5337fcf04226e5906cb1af40c6)), and the x402 vault's funding deposit ([`1aeee126...`](https://stellar.expert/explorer/testnet/tx/1aeee12688d6b0d299bb5c367c635ce98f2488835e79fd311137c3235c331a3c)).

### What Each Step Costs
Fees that the network charged for these transactions, read from Horizon. On Testnet a relay pays them; the wallet itself needs no XLM.

| Step | Fee in XLM | Signed with | Transaction |
|---|---|---|---|
| Open a wallet with its own rules | 0.01002 | ML-DSA-65 | [`2b90a735...`](https://stellar.expert/explorer/testnet/tx/2b90a735dbe73a7ea0b4502832d696a02184fda9b264093bbc0fe70c06965f5e) |
| Set an agent's limits and payee list | 0.01196 | ML-DSA-65 | [`4c51af43...`](https://stellar.expert/explorer/testnet/tx/4c51af43b567d905eefb3ae147f898f684f7658bd26a657d5786dc5c9ad66f18) |
| First deposit, split 70/20/10 | 0.01947 | the depositor | [`bc9f4f84...`](https://stellar.expert/explorer/testnet/tx/bc9f4f84d438fd1e25b862ab19bcdf7d54c6ac5a1770fb09c00d9cac9a5ee58e) |
| Agent pays an x402 seller | 0.00240 | the agent's key | [`3703d358...`](https://stellar.expert/explorer/testnet/tx/3703d358296d88103345531afacce3d8463cf6a5d463c21f5f1428d51ad32610) |
| Agent pays a merchant on its list | 0.00214 | the agent's key | [`cdf29e22...`](https://stellar.expert/explorer/testnet/tx/cdf29e22aee15ef0eba3df31c570820ea25b748b285b729f8c2e9ff494bbb857) |
| A payment over the limit, refused on the ledger | 0.00208 | the agent's key | [`a3404134...`](https://stellar.expert/explorer/testnet/tx/a3404134c4c6a479af3cb272c9df93c5d5dac4a98d4cfbe26255e60ac464d8b9) |
| Withdraw from the cold bucket | 0.00240 | ML-DSA-65 | [`68b4337b...`](https://stellar.expert/explorer/testnet/tx/68b4337b648a48ccc687a8eeea33884ac7ab97e0087741ff9d11eb262aa1c8c5) |
| Stop 25 vaults | 0.00180 | ML-DSA-65 | [`01cfea7d...`](https://stellar.expert/explorer/testnet/tx/01cfea7d39d5404621073dcac8587b39696c29be6c04ceaa717b0b8b328a5868) |
| Stop every wallet of one owner | 0.00160 | ML-DSA-65 | [`0cd8b9dd...`](https://stellar.expert/explorer/testnet/tx/0cd8b9ddd7448c6ae7a293c50422ecb52986856337ccddb16248f56273f0b00b) |
| Settle a stream of 10 tokens | 0.00086 | the buyer's vouchers | [`c55ddf82...`](https://stellar.expert/explorer/testnet/tx/c55ddf82d8a075b8c7819e0b7dfd675b19b8f0482d66f29f2699ee62fc0e9481) |

At 0.12 USD per XLM (the oracle price on 24 December 2026) a guarded agent payment costs about 0.03 US cents, and stopping 25 vaults with a post-quantum signature costs less than that.

### Verified Live Measurements
- **ML-DSA-65 enforcing CPU:** `3,963,646` instructions for `activate_fleet_lockdown` and `4,881,171` for `CustomAccount::__check_auth` on Vault Alpha (about 4% of the 100M per-transaction budget, about 4.8x and 6.0x a ~820k Ed25519 baseline).
- **Delegated CAP-71 rejections (enforcing simulations with the separate agent key):** `XLM_SAC.approve` -> `#7 DelegateNotAuthorized`; transfer to a non-allowlisted recipient -> `#10 RecipientNotAllowlisted`; transfer of `AgentHot + 1 stroop` -> `#15 InsufficientBucketBalance`; transfer on an unregistered SAC -> `#7 DelegateNotAuthorized`. The host surfaces each as `Error(Auth, InvalidAction)`; the contract code is decoded from the diagnostic events.
- **Reserve timelock on the guardian path (enforcing simulations, ML-DSA-65 signature):** a transfer and an allowance that would reach into the reserve both fail with `#16 TaxReserveLocked`.
- **x402 refusals (`@x402/stellar` facilitator, live vault):** 20 XLM -> `#13 PerTxCapExceeded`; 0.05 XLM to an unlisted payee -> `#10 RecipientNotAllowlisted`. Both are also on the ledger as `FAILED` transactions: [`a3404134...c464d8b9`](https://stellar.expert/explorer/testnet/tx/a3404134c4c6a479af3cb272c9df93c5d5dac4a98d4cfbe26255e60ac464d8b9) and [`bc08d7e2...b26765bd`](https://stellar.expert/explorer/testnet/tx/bc08d7e22c3469dc12e5e5e81d5795a540976d8062cf88f7487e7ccdb26765bd).
- **Protocol 30 controls (ledger 6,419,814):** baseline recording `XLM_SAC.approve(Vault Alpha)` FAILED (`host.0.storage.try_borrow_mut failed`); Control A on the `Wasm` control vault SUCCESS (`1,990,361` CPU, one recorded `sorobanCredentialsAddressV2` entry for the control vault); Control B `VaultAlpha.deposit_muxed` SUCCESS (`1,959,771` CPU, source-account auth) and `VaultAlpha.get_state` SUCCESS. Vault Alpha's executable is `contractExecutableExternalRef` (owner `parsec-fleet-manager`, tag `parsec-fleet-v1`); the control vault's is `contractExecutableWasm`.
- **During lockdown:** Vault Alpha `is_lockdown_image() == true`, `agent_spend` fails with `#100 LockdownError::FleetEmergencyLockdown`, a payment of the x402 vault fails with `#24 TreasuryError::FleetLockedDown`, read-only views stay available.
- **Red-team simulations:** 10,000 XLM spend -> `#13 PerTxCapExceeded`; unlisted recipient -> `#10 RecipientNotAllowlisted`; unknown feed -> `#4 GuardError::InsufficientQuorum`; vault token-symbol spoof -> `#21 InvalidAssetSymbol`; channel token-symbol spoof (USDC priced as XLM) -> `#18 ChannelError::InvalidAssetSymbol`.
- **TTL (`pnpm extend:ttl`):** 105 tracked entries (30 contract instances, 6 WASM code entries and 69 persistent data entries: buckets in both tokens, totals, policies, token symbols, channel `#1` and the 25 `FleetVaultAt` registry slots) are live to at least ledger 7,467,362 (about 60 days, late February 2027), extended in 105 `ExtendFootprintTTL` transactions for 71.9 XLM of rent.

## How to Run

### Prerequisites
- `rustc 1.100.1` (`wasm32v1-none` target); `rust-toolchain.toml` selects it. The contracts on Testnet were built on Linux x86-64 and CI rebuilds them there on every push, byte for byte. The same compiler on Windows gives the same behaviour and other bytes for some of them, so compare hashes (`node scripts/verify-deployment.mjs`) on Linux.
- `stellar 30.1.0`
- `node v22.14.0` and `pnpm 10.28.0`

### Environment Configuration
Copy `.env.example` to `.env` (`pnpm deploy:testnet` writes it). Secrets are only ever runtime environment variables and the gitignored `.env`.

- **Zero-secret local startup:** with `PARSEC_FEE_PAYER_SECRET` unset, the API generates an ephemeral Testnet keypair in memory, funds it through Friendbot on the first write, and logs only its public key. Read-only routes spend 0 XLM. The first message to the live agent deploys a vault for this copy, with the limits of the hosted demo; it lives until the process ends.
- **Key separation:** `PARSEC_FLEET_GUARDIAN_SEED_HEX` (fleet lockdown only; the only guardian seed a hosted API may hold), `PARSEC_VAULT_GUARDIAN_SEED_HEX` (vault custody, price guard and channel token registry; offline, local only), `PARSEC_AGENT_SECRET` (separate CAP-71 agent), `PARSEC_MERCHANT_SECRET` (independent payee; local only). `pnpm deploy:testnet` reuses existing values from a local `.env`, otherwise generates fresh ones, and pins the public guardian commitments in `deployments/testnet.json`.

- **Derived hot keys:** the API derives the channel voucher signer, the live agent key and the model gateway key from `PARSEC_FEE_PAYER_SECRET` (HKDF-SHA256, one label per role). `pnpm deploy:testnet` registers them; `pnpm register:hosted-keys` does it for an existing deployment.
- **Language model:** the API calls `services/model`, a Cloudflare Worker with a Workers AI binding and no API key. It tries three models in order and accepts only requests signed with the derived gateway key. For your own deployment, put your public key in `services/model/wrangler.jsonc`, run `npx wrangler deploy` there and set `PARSEC_MODEL_GATEWAY_URL`; or set `PARSEC_LLM_API_KEY` (OpenRouter), which is also used as a fallback after the gateway.
- **Error reports:** set `SENTRY_DSN` to receive crashes, warnings, failed API answers and browser errors in Sentry; the hosted API sends them through the same signed gateway. Request bodies, IP addresses and query strings are never included. The server prints one JSON line per page view and API call (`logRequests` in `apps/api/src/monitoring.ts`).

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
node scripts/prove-fleet-freeze.mjs          # Proof #15: 8 agents pay, one order stops them all
node scripts/prove-kill-switch.mjs           # Proof #16: one signature, two Parsec wallets and an OpenZeppelin account
node scripts/prove-outside-sellers.mjs       # Proof #17: test USDC to two outside x402 sellers
node scripts/prove-p30-bug-controls.mjs      # P30 control experiments
pnpm extend:ttl                              # instances, WASM codes, live data to >= 1,050,000 ledgers; sponsor >= 5,000 XLM

pnpm verify:live     # one-command read-only verifier, exit 0 only on 100% PASS
pnpm heartbeat        # 15 read-only live guard runs -> deployments/live-runs.json
node scripts/check-hygiene.mjs
```

Current results: `cargo test --workspace` 196 Rust tests (35 channel, 22 fleet manager, 10 lockdown, 20 price guard, 3 RedStone adapter, 85 treasury, 10 types, 8 kill switch, 3 batch); `pnpm test` 570 TypeScript tests (171 `@parsec/sdk`, 31 `@parsec/cli`, 23 `@parsec/mcp`, 294 `@parsec/api`, 51 `@parsec/web` component tests in jsdom); `pnpm test:e2e` 24/24 checks and `pnpm verify:live` 25/25 checks (100% PASS) against the Testnet fleet.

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
parsec muxed CDFKIJWOKXCGZPVFUWOGLLNP3HAMRESYVD3UYNW7UEDC6VKHBH7B6UVN 4021
parsec decode WDFKIJWOKXCGZPVFUWOGLLNP3HAMRESYVD3UYNW7UEDC6VKHBH7B6AAAAAAAAAAPWULCQ
parsec price --asset XLM
parsec discover http://127.0.0.1:8787
parsec pay http://127.0.0.1:8787/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle
parsec fleet status
```

```json
{ "mcpServers": { "parsec": { "command": "npx", "args": ["-y", "https://parsec-treasury.onrender.com/parsec-mcp.tgz"], "env": { "PARSEC_API_URL": "https://parsec-treasury.onrender.com" } } } }
```

`pnpm build` packs the server into that file (`scripts/build-mcp-package.mjs`), so nothing has to be cloned or built. Add `PARSEC_VAULT_ID` and `PARSEC_AGENT_SECRET` and the local server gains two more tools that spend from your own vault: `parsec_wallet` (limits, balance, frozen or not) and `parsec_buy` (request, 402, signed payment, answer). The hosted `/mcp` never offers them, because it would need the key.

The same 10 tools are available remotely at `POST /mcp` (`{"type": "http", "url": "<origin>/mcp"}`). `parsec_execute_agent_spend` is the only tool that can submit a transaction (`readOnlyHint: false`). `pnpm demo:mcp` runs a real MCP client against the built server.

## Appendix: Integrations

- **Remote MCP over HTTP (`POST /mcp`, `GET /mcp`):** stateless Streamable HTTP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`). Errors: `-32700`, `-32600`, `-32601`, `-32602`.
  ```bash
  curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```
- **Agent discovery:** `GET /llms.txt`, `GET /skill.md`, `GET /.well-known/parsec.json` (contracts, MCP catalog, MPP pricing, endpoints), `GET /api/audit-log` and `/api/audit-log.csv` (the 17 deployment proofs, session events and recent RPC events). The MCP catalog, CLI help and well-known document come from one shared catalog in `@parsec/sdk`.
- **Signed webhooks:** blocked spends (`policy.cap_exceeded`, `policy.recipient_not_allowlisted`), red-team blocks and fleet lockdown / restore emit events signed with `X-Parsec-Signature-256: sha256=<HMAC-SHA256>` (`PARSEC_WEBHOOK_SECRET` or a per-process key). Routes: `GET /api/webhooks/events`, `POST /api/webhooks/verify`, `POST /api/webhooks/test`.
- **Live stats and heartbeat:** `pnpm heartbeat` appends SHA-256 fingerprinted read-only guard runs to [`deployments/live-runs.json`](../deployments/live-runs.json) (8 checks per run, including the pinned guardian commitments). `GET /api/stats` (SHA-256 sealed), `POST /api/stats/check`, `GET /api/snapshot`; `/?view=stats` re-derives the hash in the browser. The committed log holds 30 runs, all 8/8 PASS; the latest 15 ran against the current fleet at ledgers 6,401,325 to 6,401,343 (XLM $0.1141, USDC $0.9998).
- **Mission Control extras:** CAP-84 Sub-Account Studio (W... encoder, decoder, QR, 70/20/10 preview), Plain / Technical modes (`?mode=plain|technical`), Fleet Exposure & Rent Savings Calculator, in-browser ML-DSA benchmark and Policy Builder (ML-DSA loaded on demand).
- **Telegram bot and Mini App (optional):** `POST /api/telegram/webhook` is a read-only bot (`/start`, `/help`, `/fleet`, `/check <amount>`, `/stats`, `/proofs`, inline buttons) and the Mini App is the SPA at `/?tg=1` with a self-hosted bridge (no CDN script). `PARSEC_TELEGRAM_BOT_TOKEN` and `PARSEC_TELEGRAM_WEBHOOK_SECRET` are optional; without a token the webhook runs as a dry run that returns the reply in JSON. `GET /api/telegram/status` reports the configuration as booleans.
- **Security headers:** the SPA sends `default-src 'self'; script-src 'self'; ...; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`; the offline recovery signer (`/recovery`, `/api/recovery-html`) sends `X-Frame-Options: DENY` and a hash-pinned `default-src 'none'` policy.

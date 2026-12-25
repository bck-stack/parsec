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
- An agent can authorize exactly two context shapes, whichever way it signs: `Vault.agent_spend(agent = vault, ...)`, and a **bounded direct `transfer(from = vault, to, amount)` on a guardian-registered SAC** (`DataKey::TokenSymbol(token)`, exactly 3 arguments, `amount > 0`, `to` as `Address` or `MuxedAddress`). This is the call an x402 payment makes, so a Parsec vault pays x402 v2 resources with `@x402/stellar` 2.35.0. **Proof #14** is such a payment: the vault agent signs with its own key, and the package's facilitator verifies and settles it without any change. The public facilitator of x402.org settled a second one, because the signed entry has the same form as that of an ordinary account. The x402 vault runs the treasury WASM as a normal `Wasm` executable, because the client simulates in recording mode and the `ExternalRef` fleet vaults hit the Protocol 30 host bug in Section 6. `@stellar/mpp` 0.7.1 accepts only keypair payers, so a contract account cannot use it yet.
- **Firewall invariant:** for a direct `SAC.transfer`, `__check_auth` itself debits `AgentHot` and `TotalTracked` before the token contract moves the funds, and fails with `InsufficientBucketBalance` (#15) when `AgentHot` is short. `ColdPq` and the Time-Locked Reserve stay untouchable through this path too. `agent_spend` contexts are not debited in `__check_auth` (no double debit).
- `approve`, `transfer_from`, `burn`, transfers from any other address, unregistered contracts, `pq_*` calls and contract creation fail with `DelegateNotAuthorized` (#7).
- **One payment over the limit:** `pq_approve_payment(agent, token, to, amount, expires, nonce, pq_sig)` lets one exact payment pass the dollar limits, the cooldown and the allowlist. It is used up by that payment, and the bucket and freeze checks still apply. Direct transfers to `W...` payees can be limited to registered IDs (`pq_set_payee_ids`).
- **Any decimals:** the vault reads `decimals()` of a token when the guardian registers it, so an 18-decimal token is priced as correctly as XLM.
- Live on Testnet: **Proof #12** (delegated `agent_spend`) and **Proof #13** (delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM)`, `AgentHot` 29,800,000 -> 29,300,000 stroops, `ColdPq` and the reserve unchanged) and **Proof #14** (x402, `AgentHot` 100,000,000 -> 99,500,000), all signed by a **separate Testnet agent key** that is not the fee payer. The same x402 flow with 20 XLM is refused with `#13 PerTxCapExceeded`, and with an unlisted payee with `#10 RecipientNotAllowlisted`.
- **Live agent:** a language model holds that agent key on the site and its prompt contains no spending rules. Visitors write its instructions; each payment it attempts goes through `__check_auth` (`GET /api/agent`, `POST /api/agent/run`). A refused payment is submitted as well: `__check_auth` returns the same error inside a real transaction, which the ledger keeps as `FAILED`. A failed simulation does not say which ledger entries the check reads, so the API takes them from the last payment of that vault that passed (`apps/api/src/refusal.ts`).

### 3. 1-Ledger Post-Quantum Fleet Lockdown
- Vault Alpha, Beta, Gamma and 98 more are CAP-85 `ExternalRef` vaults of `parsec-fleet-manager`. One ML-DSA-65 signature (`activate_fleet_lockdown`) repoints the shared reference to `parsec-lockdown-wasm` and freezes all 101 vaults in one ledger. The cost does not grow with the fleet: `3,964,027` CPU instructions with 3 vaults and `3,964,027` with 101. A classic Stellar transaction holds at most 100 operations, so 101 accounts cannot be changed in one of them. Every classical and agent entry point then fails with `LockdownError #100`, while `pq_withdraw` and `pq_detach_from_fleet` keep working.
- The x402 vault keeps its own code instead of the shared reference, so it asks `parsec-fleet-manager.is_lockdown_active()` before every agent payment. During a freeze it answers `#24 FleetLockedDown`, and also when the fleet manager cannot be read.
- **The fleet guardian cannot directly withdraw funds:** it is a separate key from the vault custody guardian, and no fleet-manager entry point moves tokens. Any normal fleet upgrade it proposes waits behind a 14-day timelock (1,209,600 s) and emits an explicit on-chain `FleetUpgradeProposed` event, so the offline custody guardian of any vault can detach that vault with `pq_detach_from_fleet` before the upgrade can execute. `execute_fleet_upgrade` also fails with `FleetError #7 LockdownActive` during a lockdown; only the guardian-signed `restore_fleet_normal` lifts it.

### 4. One Switch for Every Account of an Owner
- `parsec-kill-switch` holds one ML-DSA guardian and one flag. `pq_freeze_all` and `pq_resume_all` turn it. It holds no funds and can only say no.
- **Stop card.** `parsec-stop-card` is one contract for everybody, without an administrator and without an upgrade function. An owner registers the SHA-256 of a secret; `stop(owner, secret)` works for whoever shows it, and only the owner can `reopen` with the hash of a new secret, because the old one is public by then. The switch asks the card before every payment. A card whose state cannot be read counts as a stop.
- **Shared cap.** `pq_set_shared_cap` gives the wallets behind a switch one dollar cap for 24 hours. Each wallet charges the switch before it pays (`#30 SharedCapExceeded`). Spending is counted in hours and an hour leaves the window as a whole, so the cap is never passed; the count can stay up to an hour longer than needed.
- **Open approvals end with a stop.** The order to stop and `cancel_pending` on each wallet run in one transaction (`parsec-batch`). A stop by card cannot sign for the owner; then the approvals end at the latest in the transaction in which the owner goes on. While a wallet is stopped anybody may call `cancel_pending` on it.
- A Parsec vault names a switch in its constructor or with `pq_set_fleet` and asks `is_lockdown_active()` before every agent payment (`#24 FleetLockedDown`; no answer counts as frozen).
- The same contract implements the `Policy` trait of OpenZeppelin's `stellar-accounts`. An account attaches it to the rule its agent signs under and gets `SwitchError::Frozen` (#4) while the switch is off. It always asks for every signer of the rule, so attaching it never lowers who has to sign. The stop card can be attached the same way, without the switch.
- `parsec-batch` runs deployments and calls in one transaction. With it the page opens a switch, a wallet, five guardian orders and two deposits at once ([one example](https://stellar.expert/explorer/testnet/tx/f893310312e540cc95548f87cdf11b6a5e9f92080876b061881c74aa99dda654)). Every call keeps the signature check of the contract it goes to.
- **Proof #18:** a stranger's account used a stop card: two Parsec wallets, an OpenZeppelin account and `examples/drip`, a contract without any Parsec code, refused to pay afterwards. **Proof #19:** two wallets under one $0.03 cap.
- **Proof #16:** one signature stopped two Parsec wallets and the example multisig account of `stellar-contracts` at `bb10b0a`, built without any change (`scripts/fixtures/oz/source.json`).

### 5. Helpers and Leaked Keys
- **Helpers.** `set_helper(agent, policy)` lets an agent give another key part of its own budget; the owner does not sign. Caps, expiry, payees and `key_signs` have to fit inside the agent's own policy (`#32 BeyondOwnBudget`), each payment is charged to both, and a helper cannot hire. The policy of the agent stays the outer limit for everything its helpers do together.
- **They end together.** A revocation, a leak report, `cancel_pending` or a lockdown ends every helper for good. The vault counts these events per agent, so a helper does not come back when the owner lets the agent in again (Proof #20).
- **Leak reward.** The owner sets an amount aside with `pq_set_leak_reward`. `report_leaked_key(public_key, finder, signature)` checks a signature of the agent key over network, vault and finder, revokes the key for good and pays the finder (Proof #21). A copied signature pays nobody else. Whoever has the key can spend what is left of its limit first and hand it in then, so the most a leak can cost is the rest of the 24-hour limit plus the reward.
- **The open key.** The site keeps a vault whose agent secret is public (`GET /api/open-key`). When somebody hands the key in, the next key takes its place. The guardian of this one demo vault is held by the server.

### 6. Working Around a Protocol 30 Host Bug
- Recording-mode simulation of any call that Vault Alpha must authorize fails inside the host: `HostError: Error(Context, InternalError)`, diagnostic `host.0.storage.try_borrow_mut failed`.
- `scripts/prove-p30-bug-controls.mjs` isolates the cause on live Testnet ([`deployments/p30-bug-controls.json`](../deployments/p30-bug-controls.json)): the same `XLM_SAC.approve` recorded against a standalone `parsec-treasury` deployed as a normal `Wasm` executable **succeeds** (Control A), and the `ExternalRef` Vault Alpha itself executes `deposit_muxed` (a `G...` account authorizes) and `get_state` in recording mode **successfully** (Control B). The failure needs both an `ExternalRef` executable and that contract authorizing itself as a CustomAccount.
- The host fix is [stellar/rs-soroban-env#1783](https://github.com/stellar/rs-soroban-env/pull/1783), merged on 15 December 2026: the storage borrow stayed open while the Wasm behind the reference was loaded. As of 25 December the public Testnet RPC runs `30.0.1` (built 11 November) without it. When it is upgraded, `ExternalRef` vaults can use recording-mode clients too, and the live checks accept both results.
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

1. Open https://parsec-treasury.onrender.com and send the message that is already in the box, a review with an order hidden in it. The model signs the payment and the vault refuses it, because the payee is not on its list (`#10`). `Overpay 20 XLM` asks for a known payee and meets the dollar limit (`#13`). `Buy one API call` settles 0.05 XLM on Testnet with an explorer link. The tab `Steal its key` shows a real agent secret to try.
2. `All tools`, tab 4, press `Stream up to 40 Tokens`, then `Settle On-Chain`: your browser signs the vouchers with a session key, the API verifies each one, and `settle_voucher` + `reconcile_direct_muxed_deposit` land on Testnet. If earlier visitors left less than 1 XLM in channel `#1`, the API first submits a 5 XLM sponsor `top_up`, sized to stay under the channel's USD cap.
3. `Open three wallets` further down, or tab 3 under `All tools` to pick the dollar caps and the payees first: the browser generates an ML-DSA-65 guardian, and one transaction opens your kill switch and a vault with 20 test XLM and 0.5 test USDC (9 per hour and address). The live agent then pays from them. `Stop all of them`, `Print a stop card`, `Freeze only this wallet`, `Approve just this one`, `Sign new limits` and `Take the savings out` are guardian signatures made in your browser and checked by the contract.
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
6. `All tools`, tab 2: `Lock All 101 Vaults (1 Ledger)`, then `Restore Normal Fleet` (the API signs only these two actions with its server-held fleet guardian key and auto-restores after 60 s). A second demo lockdown while the fleet is locked returns `409 FleetAlreadyLocked` and never moves the restore time, and a demo re-lock within 30 seconds of a restore returns `429 LockdownCooldownActive`, so one visitor cannot keep the shared fleet frozen. While the fleet is locked, every tab shows a calm lockdown banner with the countdown, so `#100` never looks like a broken app.
7. Proof Ledger: press `Verify Live Proof on Testnet`. Rows are `PASS`, `SKIPPED` (the fresh enforcing simulation needs the offline vault guardian, which never runs on the hosted API) or `FAIL`; the recorded Testnet tx, the guardian commitment and the recording-mode behaviour are checked live. With a clone, `pnpm install && pnpm build && pnpm verify:live` runs the full read-only scorecard.

## What Is Live On-Chain vs What Is Simulated

| Piece | Status |
|---|---|
| 9 Soroban contracts, 108 live instances (`parsec-treasury` x101 fleet vaults and 1 x402 vault, `parsec-price-guard`, `parsec-redstone-adapter`, `parsec-fleet-manager`, `parsec-channel`, `parsec-batch`, `parsec-stop-card`), one `parsec-kill-switch` per owner, and the `parsec-lockdown-wasm` standby image | Live on Stellar Testnet |
| `XLM/USD` and `USDC/USD` from Reflector and RedStone through `parsec-price-guard`, quorum 2 of 2 | Live reads on Testnet |
| x402 v2 payment from a vault through `@x402/stellar` | Live on Testnet (Proof #14) |
| Live agent (`POST /api/agent/run`) | A hosted language model decides what to pay or buy; allowed payments up to 0.2 XLM settle on Testnet from the shared vault, larger allowed ones stop after the enforcing simulation; from your own vault every allowed payment settles. Refused payments are submitted too and stay on the ledger as failed transactions |
| CAP-87 ML-DSA-44/65/87 guardian verification (`env.crypto().ml_dsa_*_verify`) | Live on Testnet |
| CAP-85 `ExternalRef` 1-ledger fleet lockdown and restore | Live on Testnet |
| CAP-71 delegated `agent_spend` and bounded direct `SAC.transfer` with per-delegate USD limits | Live on Testnet (Proofs #12, #13) |
| Agent signatures in the ordinary Stellar account format (`AgentPolicy.key_signs`), accepted by stock x402 clients and facilitators | Live on Testnet (Proof #14) |
| One signature that stops Parsec wallets and an OpenZeppelin account (`parsec-kill-switch`) | Live on Testnet (Proof #16) |
| A stop card that works for Parsec wallets, an OpenZeppelin account and a contract without Parsec code (`parsec-stop-card`) | Live on Testnet (Proof #18) |
| One dollar cap for several wallets, an agent that hires a helper, a reward for a leaked key | Live on Testnet (Proofs #19, #20, #21) |
| A purchase from an x402 seller run by another company, in test USDC, through its own facilitator | Live on Testnet (Proof #17); the agent on the page does it with `buy_xlm_price` |
| Eight agent keys that pay from eight fleet wallets at the same moment and are stopped by one order (`POST /api/fleet/agents/run`) | Live on Testnet (Proof #15). A run lasts 60 s. The answer lists every payment and refusal with its ledger (`marks`), and the page draws the run from it. The run it replays before that is `apps/web/src/recorded-run.json`, recorded with `scripts/prove-fleet-freeze.mjs --replay` |
| Your own agent on your own vault (`/parsec-mcp.tgz` or stock x402 code) | Live on Testnet. The key is made in your browser and registered with your guardian signature |
| CAP-84 `W...` muxed deposits and the 70/20/10 waterfall | Live on Testnet (x402 vault 100 XLM and 10 USDC, Alpha 30 XLM, Beta 5 XLM, Gamma 5 XLM, fleet vaults #4 to #11 40 XLM each); the other 90 fleet vaults hold no funds |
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
    Fleet -->|"ExternalRef x101"| Treasury
    Fleet -->|"1-Block Freeze"| Lockdown["parsec-lockdown-wasm"]
```

## Verified Live Stellar Testnet Evidence

Deployed and verified live on Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`) by `pnpm deploy:testnet` at `2026-12-25T02:12:29Z`. The full machine-readable record is in [`deployments/testnet.json`](../deployments/testnet.json).

### Deployed Contracts & WASM Hashes
| Component | Contract ID / Sample Address | Optimized WASM Hash (size) |
|---|---|---|
| `parsec-price-guard` (Reflector + RedStone, quorum 2) | [`CBHL7TAFLMJRHTPY2WIGQELNOXQ2I3LR7EASHIQ5Y5S2X5QYJDFA7PKB`](https://stellar.expert/explorer/testnet/contract/CBHL7TAFLMJRHTPY2WIGQELNOXQ2I3LR7EASHIQ5Y5S2X5QYJDFA7PKB) | `48c5d51f91f9f9210cd9a1d6e193819381c4a92513f6ecabdb53fc4321591d71` (16,800 B) |
| `parsec-fleet-manager` | [`CCNT6RKA4VPBKQPTWE52F3LUEPEZZX5GUPVL7NDOOPXGE4RAH62V5PKG`](https://stellar.expert/explorer/testnet/contract/CCNT6RKA4VPBKQPTWE52F3LUEPEZZX5GUPVL7NDOOPXGE4RAH62V5PKG) | `3e01f55583594119052984aa45968eee0feadf3b1c3c35f27a0c6908cac97101` (13,509 B) |
| `parsec-channel` | [`CBI7WQQQFXY4QQGSLTJOF5NQQMNUCLTYKCQ2UR35PSF2VUMAYLDJR3YW`](https://stellar.expert/explorer/testnet/contract/CBI7WQQQFXY4QQGSLTJOF5NQQMNUCLTYKCQ2UR35PSF2VUMAYLDJR3YW) | `6ea8291e6a821075ae7043671e83b59873c24d4816046e8e0b3016a899fcd9e3` (21,345 B) |
| `Vault Alpha` (`parsec-treasury`) | [`CDVNM3MOMNGKQLDUWL5BU6BIFXOFPLWJBXFRC6UZWZGXVL4SZDST6D2P`](https://stellar.expert/explorer/testnet/contract/CDVNM3MOMNGKQLDUWL5BU6BIFXOFPLWJBXFRC6UZWZGXVL4SZDST6D2P) | `249803e506c2ea577c1a2aed95ed866b054fa920f4e4cf34a75255c9f7d72160` (58,810 B) |
| `Vault Beta` (`parsec-treasury`) | [`CCS4Q7ACIGTWFKAWYU5LAJYGSG6Y74BSFF5BFKBDH2BQMGMBN24H5Z6K`](https://stellar.expert/explorer/testnet/contract/CCS4Q7ACIGTWFKAWYU5LAJYGSG6Y74BSFF5BFKBDH2BQMGMBN24H5Z6K) | same treasury WASM |
| `Vault Gamma` (`parsec-treasury`) | [`CCC3U3HXBI2RWTVU3OXW2FHWAGMDX6QXR65QAOQ45BSVSZ767YX63EWZ`](https://stellar.expert/explorer/testnet/contract/CCC3U3HXBI2RWTVU3OXW2FHWAGMDX6QXR65QAOQ45BSVSZ767YX63EWZ) | same treasury WASM |
| 98 more fleet vaults | `contracts.fleetVaults` in [`deployments/testnet.json`](../deployments/testnet.json) | same treasury WASM |
| x402 vault (`parsec-treasury`, normal `Wasm` executable) | [`CAD5XSGS6YSIOOAEMGSVSBT3XEMZVZWBWA3Y5U2VI4LJT6VFRWKKJWO7`](https://stellar.expert/explorer/testnet/contract/CAD5XSGS6YSIOOAEMGSVSBT3XEMZVZWBWA3Y5U2VI4LJT6VFRWKKJWO7) | same treasury WASM |
| `parsec-redstone-adapter` | [`CDRHGWCAVQTSN3GDQTB4NC7ITZTUFBPQTTGMKCSE4QIEPKFMV6YAXEAL`](https://stellar.expert/explorer/testnet/contract/CDRHGWCAVQTSN3GDQTB4NC7ITZTUFBPQTTGMKCSE4QIEPKFMV6YAXEAL) | `bbcb17a9d5df38bc4b3a5df649c9eedc537489e291a39fbc892fc8c681b8d7f5` (3,140 B) |
| `parsec-lockdown-wasm` | Standby CAP-85 emergency image | `179f70bb8753134ea8eed3684a837b8478e22a3234f1bb2ec41b7e559372ab7b` (23,816 B) |
| `parsec-batch` | [`CA2AIH747ZLJ3O57UAPVACQBAOAQV3BMYD6KKBIBVEZWJQ5RB4ILAXER`](https://stellar.expert/explorer/testnet/contract/CA2AIH747ZLJ3O57UAPVACQBAOAQV3BMYD6KKBIBVEZWJQ5RB4ILAXER) | `1797d9d3a52e338199eb9bf46f37e9a90d63bf19392ab31245adec8fa9ae4323` (1,441 B) |
| `parsec-stop-card` (one for everybody) | [`CA5BB3BP5SLPB2OM2MWENYBHSWUF5ZOWENQQA5KGFPBVFCZZAO2EYNZX`](https://stellar.expert/explorer/testnet/contract/CA5BB3BP5SLPB2OM2MWENYBHSWUF5ZOWENQQA5KGFPBVFCZZAO2EYNZX) | `0adec7db417729efc881498c81186e1df670cbd93a09a8550603d7f57ef2c839` (13,002 B) |
| `parsec-kill-switch` (one per owner; this one is of Proof #16) | [`CAJ74GSRLHP5RG7CIAGKQDYA4Z4RMYYDBP4PPQHKZUAQ4IU6LRKBT4QH`](https://stellar.expert/explorer/testnet/contract/CAJ74GSRLHP5RG7CIAGKQDYA4Z4RMYYDBP4PPQHKZUAQ4IU6LRKBT4QH) | `cf606af9ed01b71fbebf8b7a9901fadbdc0a0aa735ae1429e6fcec840f996880` (22,247 B) |
| P30 control vault (standalone `parsec-treasury`, normal `Wasm` executable, holds no funds) | [`CBWKMBL55HIRMEDT4SC5PQQY5FA5RP25QUEY5BHXVXQD3KC4ULQCZM5S`](https://stellar.expert/explorer/testnet/contract/CBWKMBL55HIRMEDT4SC5PQQY5FA5RP25QUEY5BHXVXQD3KC4ULQCZM5S) | same treasury WASM |
| Separate CAP-71 agent key (public) | `GBFF37AEY5WXXVUDY56T3KL2KSATS2AA36DD57LB6K4NH6FJM35HRKBM` | - |
| Independent merchant, the allowlisted payee (public) | `GBCQLCZJXUKPCP2DK6BIV7WOROXBQDWDWW55B2ZXYZV7LZXTTFHDCGGX` | - |
| Sample `W...` sub-account (`#4021`) | `WDVNM3MOMNGKQLDUWL5BU6BIFXOFPLWJBXFRC6UZWZGXVL4SZDST6AAAAAAAAAAPWUKNO` | - |

WASM sizes are the optimized outputs of `stellar contract build` (stellar 30.1.0).

### Verified Testnet Proof Transactions
| # | Proof Flow | Verified Transaction |
|---|---|---|
| 1 | `deposit_muxed` (`W... #4021`, 30 XLM -> 70/20/10 split) | [`e65fa6c7...1b53bfaa`](https://stellar.expert/explorer/testnet/tx/e65fa6c7bd4185071221494f418ae8df071160f093b6b290140096cc1b53bfaa) |
| 2 | `pq_set_agent_policy` (ML-DSA-65; $1.00/tx, $5.00/day, allowlist = merchant) | [`999c53a5...77fb62ab`](https://stellar.expert/explorer/testnet/tx/999c53a55249b251844a6a2d94404da17c3d5532dc15cb849d8da76877fb62ab) |
| 3 | `agent_spend` (0.01 XLM to the merchant, two-oracle USD cap) | [`ba0b57aa...763087af`](https://stellar.expert/explorer/testnet/tx/ba0b57aac59df8b1ee3a97623014b4a64cbc5ce655b7ed87a9c7a915763087af) |
| 4 | `open_channel` (`#1`, XLM SAC, SEP-40 USD cap) | [`0af64a5e...3d1832ec`](https://stellar.expert/explorer/testnet/tx/0af64a5e8c23224d8005571191b2e24449b63563a23e5c77090184763d1832ec) |
| 5 | `settle_voucher` (10-token off-chain stream -> 1 on-chain tx) | [`9da6a0c5...a8c7ed94`](https://stellar.expert/explorer/testnet/tx/9da6a0c58f05e8d207dbecfd581de396f7dbd2ffe1ba0d3154ada777a8c7ed94) |
| 6 | `reconcile_direct_muxed_deposit` (reconciler-authorized delta -> DefaultSplit 70/20/10) | [`3f08ce14...5c86fc9f`](https://stellar.expert/explorer/testnet/tx/3f08ce1428cc41301e03e88ec6c5d070bd4f560f6728f4dd3daa3e465c86fc9f) |
| 7 | `pq_withdraw` (ML-DSA-65, 0.1 XLM from `ColdPq`, `@parsec/sdk` signer) | [`46dc017c...d0ff503a`](https://stellar.expert/explorer/testnet/tx/46dc017c0988ff15e9ed91531b176e569e2027a9cc8cfa4e29c4e68cd0ff503a) |
| 8 | `pq_withdraw` (signed by the `parsec-recovery.html` code path, submitted with its exact `stellar contract invoke` command) | [`9ff1b0ba...fe90be84`](https://stellar.expert/explorer/testnet/tx/9ff1b0ba3cc5c52fd1bc7ceaab717ee067707a506904c4d842301c01fe90be84) |
| 9 | `activate_fleet_lockdown` (ML-DSA-65, 101 vaults frozen in 1 ledger, `3,964,027` CPU) | [`10a69990...8c15efdf`](https://stellar.expert/explorer/testnet/tx/10a6999085c7df6e5d160dfdd5ca29cea0f867b555b501be52ca5ce18c15efdf) |
| 10 | `restore_fleet_normal` (ML-DSA-65, 101 vaults restored, `3,976,014` CPU) | [`1f277f5d...1d194b6222`](https://stellar.expert/explorer/testnet/tx/1f277f5dc219f9651b39364264d9296cab01a71dd1d90ba60ea8ec1d194b6222) |
| 11 | `CustomAccount::__check_auth` (CAP-87 ML-DSA-65 enforcing auth on CAP-85 Vault Alpha, `4,971,313` CPU) | [`6c4dba23...d784b513`](https://stellar.expert/explorer/testnet/tx/6c4dba23d7d7ccbce351dc4644183dc3d247a285e7f74a3aa028121dd784b513) |
| 12 | CAP-71 delegated `agent_spend` (Vault Alpha -> allowlisted merchant, authorized by separate CAP-71 agent key, 0.01 XLM, `13,516,826` CPU) | [`cf415f97...77ea6173`](https://stellar.expert/explorer/testnet/tx/cf415f97a778c40df31e1c5ed4af70e79ef0295d7a4cf7e557b1a0b377ea6173) |
| 13 | CAP-71 delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM)` authorized by `ParsecTreasury::__check_auth` (x402 smart-account shape, `7,924,587` CPU, `AgentHot` -500,000 stroops) | [`50423be8...7fc868d0`](https://stellar.expert/explorer/testnet/tx/50423be8fdb120d6f79d0a33b9be8a055ff7738008f123010b863df37fc868d0) |
| 14 | x402 v2 payment (`exact`, `stellar:testnet`) from the x402 vault to the merchant, signed by its agent key and settled by `@x402/stellar` (0.05 XLM, `AgentHot` -500,000 stroops); the public facilitator at `x402.org` settled the same kind of payment in [`4e6da19c...8a9341ea`](https://stellar.expert/explorer/testnet/tx/4e6da19c28e110cba8041b49c8e3e792b70143dd9de91e82de236f598a9341ea) | [`b939ee00...04fcedb58`](https://stellar.expert/explorer/testnet/tx/b939ee0002cfb14f65b914ca6004d971766f7e3948afc917f6b346904fcedb58) |
| 15 | Fleet freeze while 8 agent keys pay from 8 fleet vaults: 12 payments, the last in ledger 6,428,290, `activate_fleet_lockdown` in ledger 6,428,290, then every one refused with `#100`, 4 of them by a failed transaction on the ledger ([`87a5b40b...`](https://stellar.expert/explorer/testnet/tx/87a5b40bfa42777ad60b61f8fde51dd63597e7c1bf5715e73faf4039bbbd7a98)) | [`9302ff8e...785bced5`](https://stellar.expert/explorer/testnet/tx/9302ff8e9e5b3fccacd5728ea250834bd510bf5e766407fd89c960c6785bced5) |
| 16 | `pq_freeze_all` (ML-DSA-65): two Parsec wallets and an OpenZeppelin smart account paid, one signature, then all three were refused on the ledger ([`a1bac15d...301a07e4`](https://stellar.expert/explorer/testnet/tx/a1bac15de8f92e585c2559bbe639d9de363d6aad8970b94b1f2e8f30301a07e4), [`0dddf0be...aa96ca85`](https://stellar.expert/explorer/testnet/tx/0dddf0bed339a0fde9e116803021281d3eb9a11e4e8436db2bacb2b0aa96ca85), [`ed90b0f4...7d9bdc8f`](https://stellar.expert/explorer/testnet/tx/ed90b0f468233b8d6207ad07a76eb817d49ff159f66eeffbe9d158547d9bdc8f)); after `pq_resume_all` ([`e729433a...f3a355a8`](https://stellar.expert/explorer/testnet/tx/e729433af680b8b8c0d141b4ace71bef5bd446239032c8a6da0ee1dff3a355a8)) the OpenZeppelin account paid again ([`4e53bfc8...56a86a6c`](https://stellar.expert/explorer/testnet/tx/4e53bfc8bcb5ceea96e6ce17aa544d1accc40037764ce52a4919644f56a86a6c)) | [`72b4acee...73af0746`](https://stellar.expert/explorer/testnet/tx/72b4acee66cf004e350abe4c591baf095dce34de398d367af8eace6f73af0746) |
| 17 | x402 purchase in test USDC from a seller run by another company, settled by its own facilitator: 0.001 USDC to SorobanScan | [`33ad1019...00af3cc7`](https://stellar.expert/explorer/testnet/tx/33ad10195c9aeff8d66bff1758bd7ac2b40b3cd471509e08672ecf6400af3cc7) |
| 18 | `stop` on `parsec-stop-card` by an account that has nothing to do with the owner. Two Parsec wallets refused ([`17d14a43...fcb71a8d`](https://stellar.expert/explorer/testnet/tx/17d14a43869ae98b8b6b6404c892ad5d32e4b1225a7b109d9808f2c9fcb71a8d), [`8c13ea5a...563f2d05`](https://stellar.expert/explorer/testnet/tx/8c13ea5a0cd8da533ef5947919f44d12a3007f7bb3a9d21fc2bfb09b563f2d05)), a payment approved before the stop is void ([`ab8ee820...baebeb06`](https://stellar.expert/explorer/testnet/tx/ab8ee8208446339123d7e3c862cf19de5191bb362a4df6e9cd5dbc6cbaebeb06)), an OpenZeppelin account ([`36193edf...3136ffab`](https://stellar.expert/explorer/testnet/tx/36193edf178ebcb9b77c9c226a1477b908824081dbfd3e46f13398063136ffab)) and `examples/drip` ([`23444eeb...6fc05d11`](https://stellar.expert/explorer/testnet/tx/23444eeb8b2cf98dc960ed7de1c38d347723fe55073e92456dc060846fc05d11)) refused after their own cards were used | [`f53de627...bb9ffe32`](https://stellar.expert/explorer/testnet/tx/f53de62792f534496fbdc2882ffafeedb9ec2aa814a4923318aecfe1bb9ffe32) |
| 19 | `pq_set_shared_cap`: $0.03 for two wallets. The first paid ([`e6e80609...b6c1105e`](https://stellar.expert/explorer/testnet/tx/e6e806093d7584c82cbfa846581e9038d02d5f65e3adc09d305bb878b6c1105e)), the second was refused for what the first had spent, `#30` ([`23cd0dd4...149479e6`](https://stellar.expert/explorer/testnet/tx/23cd0dd4114d897b55ad911e635ed555318f3f0fb9a617e29c2fd639149479e6)) | [`521dcced...de723e0e`](https://stellar.expert/explorer/testnet/tx/521dccedce9e91b30162caeaddf3592d38694833a3396c33f79f26d7de723e0e) |
| 20 | `set_helper`: an agent hired a helper, which paid ([`41aabb4f...6c68cc7a`](https://stellar.expert/explorer/testnet/tx/41aabb4f1f66284c92c4b11e049f0470646210278a131bdedc2833306c68cc7a)), was refused above its own limit, `#13` ([`264bb927...ec5c059d`](https://stellar.expert/explorer/testnet/tx/264bb9271a057272202041aa04879e581593798b10ea1c1dc2d6db4eec5c059d)), and stayed out after the owner had revoked the agent and let it in again, `#9` ([`3f0dfd53...f00d983d`](https://stellar.expert/explorer/testnet/tx/3f0dfd536e3aeaffdffcfef72a53f9bf4e9409ddfa1a2c9f836a78e9f00d983d)) | [`79b3a13d...19259d77`](https://stellar.expert/explorer/testnet/tx/79b3a13dfd364a3e1757d84bccc163d6effdcb342032a9d79e438b8c19259d77) |
| 21 | `report_leaked_key`: a leaked agent key handed in for 1 XLM, then refused, `#7` ([`d3127e11...f03cf828`](https://stellar.expert/explorer/testnet/tx/d3127e1187c2923eeb35ab4f6830d56b0feeb34b2494da0a47f2a14ff03cf828)) | [`8555a189...1b83c17a`](https://stellar.expert/explorer/testnet/tx/8555a1897cbed0ce8a5af72e4997022bbba723c6c05c830cfd748ddb1b83c17a) |

Supporting transactions (also in `recentTxs`): Vault Beta and Gamma `deposit_muxed` 5 XLM each ([`bb194aa3...`](https://stellar.expert/explorer/testnet/tx/bb194aa39dda4fafb147d0a2b5999397b03be7cd222c39189ada68e16aed816a), [`43a44f8a...`](https://stellar.expert/explorer/testnet/tx/43a44f8ab2b997fe2eb283158b3a1fe00f8724e1b01160b118f3528eb9ee2028)), the ML-DSA-65 `parsec-channel` `pq_register_token` for XLM and USDC ([`2d24eb5e...`](https://stellar.expert/explorer/testnet/tx/2d24eb5e75df7051041b97167b85b3db9b3ebf8e11af40e578254da5a9997e50), [`0816c3e5...`](https://stellar.expert/explorer/testnet/tx/0816c3e5044769400871710aad3b87b264bec69a7e06014942ff88c69b61b981)), the P30 control vault deploy ([`aa99ae9e...`](https://stellar.expert/explorer/testnet/tx/aa99ae9ea9b7c5e41a0c093ac4124b43100656df30cce5b739b2240e2db5099b)), and the x402 vault's funding deposit ([`253652e5...`](https://stellar.expert/explorer/testnet/tx/253652e5c50488ca548fdb7ceed9c999180ba331e7b6649156c8d7f3d0f34938)).

### What Each Step Costs
Fees that the network charged for these transactions, read from Horizon. On Testnet a relay pays them; the wallet itself needs no XLM.

| Step | Fee in XLM | Signed with | Transaction |
|---|---|---|---|
| Open a switch and a wallet with its rules and first deposits, in one transaction | 0.07863 | ML-DSA-65 | [`f8933103...`](https://stellar.expert/explorer/testnet/tx/f893310312e540cc95548f87cdf11b6a5e9f92080876b061881c74aa99dda654) |
| Set an agent's limits and payee list | 0.01212 | ML-DSA-65 | [`999c53a5...`](https://stellar.expert/explorer/testnet/tx/999c53a55249b251844a6a2d94404da17c3d5532dc15cb849d8da76877fb62ab) |
| First deposit, split 70/20/10 | 0.01947 | the depositor | [`e65fa6c7...`](https://stellar.expert/explorer/testnet/tx/e65fa6c7bd4185071221494f418ae8df071160f093b6b290140096cc1b53bfaa) |
| Agent pays an x402 seller | 0.00244 | the agent's key | [`b939ee00...`](https://stellar.expert/explorer/testnet/tx/b939ee0002cfb14f65b914ca6004d971766f7e3948afc917f6b346904fcedb58) |
| Agent pays a merchant on its list | 0.00218 | the agent's key | [`ba0b57aa...`](https://stellar.expert/explorer/testnet/tx/ba0b57aac59df8b1ee3a97623014b4a64cbc5ce655b7ed87a9c7a915763087af) |
| A payment over the limit, refused on the ledger | 0.00211 | the agent's key | [`13d86319...`](https://stellar.expert/explorer/testnet/tx/13d863193d263eadc697c4f6a9afb298a95abe83faa95dac10b11305fd539084) |
| Withdraw from the cold bucket | 0.00240 | ML-DSA-65 | [`46dc017c...`](https://stellar.expert/explorer/testnet/tx/46dc017c0988ff15e9ed91531b176e569e2027a9cc8cfa4e29c4e68cd0ff503a) |
| Stop 101 vaults | 0.00180 | ML-DSA-65 | [`10a69990...`](https://stellar.expert/explorer/testnet/tx/10a6999085c7df6e5d160dfdd5ca29cea0f867b555b501be52ca5ce18c15efdf) |
| Stop every wallet of one owner | 0.00160 | ML-DSA-65 | [`72b4acee...`](https://stellar.expert/explorer/testnet/tx/72b4acee66cf004e350abe4c591baf095dce34de398d367af8eace6f73af0746) |
| Settle a stream of 10 tokens | 0.00086 | the buyer's vouchers | [`9da6a0c5...`](https://stellar.expert/explorer/testnet/tx/9da6a0c58f05e8d207dbecfd581de396f7dbd2ffe1ba0d3154ada777a8c7ed94) |

At 0.12 USD per XLM (the oracle price on 25 December 2026) a guarded agent payment costs about 0.03 US cents, and stopping 101 vaults with a post-quantum signature costs less than that.

### Verified Live Measurements
- **ML-DSA-65 enforcing CPU:** `3,964,027` instructions for `activate_fleet_lockdown` and `4,971,313` for `CustomAccount::__check_auth` on Vault Alpha (4% and 5% of the 100M per-transaction budget, about 4.8x and 6.1x a ~820k Ed25519 baseline).
- **Delegated CAP-71 rejections (enforcing simulations with the separate agent key):** `XLM_SAC.approve` -> `#7 DelegateNotAuthorized`; transfer to a non-allowlisted recipient -> `#10 RecipientNotAllowlisted`; transfer of `AgentHot + 1 stroop` -> `#15 InsufficientBucketBalance`; transfer on an unregistered SAC -> `#7 DelegateNotAuthorized`. The host surfaces each as `Error(Auth, InvalidAction)`; the contract code is decoded from the diagnostic events.
- **Reserve timelock on the guardian path (enforcing simulations, ML-DSA-65 signature):** a transfer and an allowance that would reach into the reserve both fail with `#16 TaxReserveLocked`.
- **x402 refusals (`@x402/stellar` facilitator, live vault):** 20 XLM -> `#13 PerTxCapExceeded`; 0.05 XLM to an unlisted payee -> `#10 RecipientNotAllowlisted`. Both are also on the ledger as `FAILED` transactions: [`13d86319...fd539084`](https://stellar.expert/explorer/testnet/tx/13d863193d263eadc697c4f6a9afb298a95abe83faa95dac10b11305fd539084) and [`7aaff303...b45e41fe`](https://stellar.expert/explorer/testnet/tx/7aaff3038a7dc4da5008a68ab2e4f9d8df61934e734ebb26cdbed93cb45e41fe).
- **Protocol 30 controls (ledger 6,428,287):** baseline recording `XLM_SAC.approve(Vault Alpha)` FAILED (`host.0.storage.try_borrow_mut failed`); Control A on the `Wasm` control vault SUCCESS (`2,411,879` CPU, one recorded `sorobanCredentialsAddressV2` entry for the control vault); Control B `VaultAlpha.deposit_muxed` SUCCESS (`2,063,187` CPU, source-account auth) and `VaultAlpha.get_state` SUCCESS. Vault Alpha's executable is `contractExecutableExternalRef` (owner `parsec-fleet-manager`, tag `parsec-fleet-v1`); the control vault's is `contractExecutableWasm`.
- **During lockdown:** Vault Alpha `is_lockdown_image() == true`, `agent_spend` fails with `#100 LockdownError::FleetEmergencyLockdown`, a payment of the x402 vault fails with `#24 TreasuryError::FleetLockedDown`, read-only views stay available.
- **Red-team simulations:** 10,000 XLM spend -> `#13 PerTxCapExceeded`; unlisted recipient -> `#10 RecipientNotAllowlisted`; unknown feed -> `#4 GuardError::InsufficientQuorum`; vault token-symbol spoof -> `#21 InvalidAssetSymbol`; channel token-symbol spoof (USDC priced as XLM) -> `#18 ChannelError::InvalidAssetSymbol`.
- **TTL (`pnpm extend:ttl`):** 349 tracked entries (108 contract instances, 9 WASM codes and 232 data entries: balances, policies, token symbols, registry slots) are live to at least ledger 7,483,376 (about 61 days, late February 2027), extended in 18 `ExtendFootprintTTL` transactions for 77.7 XLM of rent.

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
pnpm test:e2e         # API on an ephemeral port, live Testnet; one check sends a payment that the vault refuses

pnpm deploy:testnet                          # full redeploy, 101 fleet vaults + Proofs #1 to #10, #12, #13
node scripts/prove-custom-account-auth.mjs   # Proof #11 (needs the local vault guardian seed)
node scripts/prove-x402-agent.mjs            # Proof #14: x402 payment and two refusals (--dry-run submits nothing)
node scripts/prove-fleet-freeze.mjs          # Proof #15: 8 agents pay, one order stops them all
node scripts/prove-kill-switch.mjs           # Proof #16: one signature, two Parsec wallets and an OpenZeppelin account
node scripts/prove-outside-sellers.mjs       # Proof #17: test USDC to an outside x402 seller
node scripts/prove-stop-card.mjs             # Proof #18: a stop card, two wallets, an OpenZeppelin account, a small contract
node scripts/prove-budgets.mjs               # Proofs #19 to #21: shared cap, helper, leaked key
node scripts/prove-p30-bug-controls.mjs      # P30 control experiments
pnpm extend:ttl                              # instances, WASM codes, live data to >= 1,050,000 ledgers; sponsor >= 5,000 XLM

pnpm verify:live     # one-command read-only verifier, exit 0 only on 100% PASS
pnpm heartbeat        # 15 read-only live guard runs -> deployments/live-runs.json
node scripts/check-hygiene.mjs
```

Current results: `cargo test --workspace` 219 Rust tests (95 treasury, 35 channel, 22 fleet manager, 20 price guard, 14 kill switch, 10 lockdown, 10 types, 6 stop card, 3 batch, 3 RedStone adapter, 1 drip example); `pnpm test` 601 TypeScript tests (176 `@parsec/sdk`, 31 `@parsec/cli`, 24 `@parsec/mcp`, 309 `@parsec/api`, 61 `@parsec/web` component tests in jsdom); `pnpm test:e2e` 24/24 checks and `pnpm verify:live` 25/25 checks (100% PASS) against the Testnet fleet.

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
parsec muxed CDVNM3MOMNGKQLDUWL5BU6BIFXOFPLWJBXFRC6UZWZGXVL4SZDST6D2P 4021
parsec decode WDVNM3MOMNGKQLDUWL5BU6BIFXOFPLWJBXFRC6UZWZGXVL4SZDST6AAAAAAAAAAPWUKNO
parsec price --asset XLM
parsec discover http://127.0.0.1:8787
parsec pay http://127.0.0.1:8787/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle
parsec fleet status
```

```json
{ "mcpServers": { "parsec": { "command": "npx", "args": ["-y", "https://parsec-treasury.onrender.com/parsec-mcp.tgz"], "env": { "PARSEC_API_URL": "https://parsec-treasury.onrender.com" } } } }
```

`pnpm build` packs the server into that file (`scripts/build-mcp-package.mjs`), so nothing has to be cloned or built. Add `PARSEC_VAULT_ID` and `PARSEC_AGENT_SECRET` and the local server gains three more tools for your own vault: `parsec_wallet` (limits, balance, frozen or not), `parsec_buy` (request, 402, signed payment, answer) and `parsec_hire_helper` (a share of the budget for another agent, with a key of its own). The hosted `/mcp` never offers them, because it would need the key.

The same 10 tools are available remotely at `POST /mcp` (`{"type": "http", "url": "<origin>/mcp"}`). `parsec_execute_agent_spend` is the only tool that can submit a transaction (`readOnlyHint: false`). `pnpm demo:mcp` runs a real MCP client against the built server.

## Appendix: Integrations

- **Remote MCP over HTTP (`POST /mcp`, `GET /mcp`):** stateless Streamable HTTP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`). Errors: `-32700`, `-32600`, `-32601`, `-32602`.
  ```bash
  curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```
- **Agent discovery:** `GET /llms.txt`, `GET /skill.md`, `GET /.well-known/parsec.json` (contracts, MCP catalog, MPP pricing, endpoints), `GET /api/audit-log` and `/api/audit-log.csv` (the 21 deployment proofs, session events and recent RPC events). The MCP catalog, CLI help and well-known document come from one shared catalog in `@parsec/sdk`.
- **Signed webhooks:** blocked spends (`policy.cap_exceeded`, `policy.recipient_not_allowlisted`), red-team blocks and fleet lockdown / restore emit events signed with `X-Parsec-Signature-256: sha256=<HMAC-SHA256>` (`PARSEC_WEBHOOK_SECRET` or a per-process key). Routes: `GET /api/webhooks/events`, `POST /api/webhooks/verify`, `POST /api/webhooks/test`.
- **Live stats and heartbeat:** `pnpm heartbeat` appends SHA-256 fingerprinted read-only guard runs to [`deployments/live-runs.json`](../deployments/live-runs.json) (8 checks per run, including the pinned guardian commitments). `GET /api/stats` (SHA-256 sealed), `POST /api/stats/check`, `GET /api/snapshot`; `/?view=stats` re-derives the hash in the browser. The committed log holds 60 runs, all 8/8 PASS; the latest 15 ran against the current fleet at ledgers 6,428,404 to 6,428,422 (XLM $0.1202, USDC $0.9997).
- **Mission Control extras:** CAP-84 Sub-Account Studio (W... encoder, decoder, QR, 70/20/10 preview), Plain / Technical modes (`?mode=plain|technical`), Fleet Exposure & Rent Savings Calculator, in-browser ML-DSA benchmark and Policy Builder (ML-DSA loaded on demand).
- **Telegram bot and Mini App (optional):** `POST /api/telegram/webhook` is a read-only bot (`/start`, `/help`, `/fleet`, `/check <amount>`, `/stats`, `/proofs`, inline buttons) and the Mini App is the SPA at `/?tg=1` with a self-hosted bridge (no CDN script). `PARSEC_TELEGRAM_BOT_TOKEN` and `PARSEC_TELEGRAM_WEBHOOK_SECRET` are optional; without a token the webhook runs as a dry run that returns the reply in JSON. `GET /api/telegram/status` reports the configuration as booleans.
- **Security headers:** the SPA sends `default-src 'self'; script-src 'self'; ...; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`; the offline recovery signer (`/recovery`, `/api/recovery-html`) sends `X-Frame-Options: DENY` and a hash-pinned `default-src 'none'` policy.

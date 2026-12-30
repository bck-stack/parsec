# Parsec Technical Reference

[Back to the README](../README.md)

Parsec is the spending limit and the stop button for AI agents on Stellar, enforced by the account itself on Protocol 30 ("Bell") and commanded by a post-quantum (ML-DSA) key. Every deposit is split 70/20/10 into a Cold PQ vault, a Time-Locked Reserve and an Agent Hot wallet, and an AI agent can only ever spend from Agent Hot, within a guardian-signed USD policy, whether it calls the vault or pays straight from it as a smart account. Parsec vaults pay standard x402 v2 resources with the published `@x402/stellar` client and any facilitator (Proof #14). A Stellar-native HTTP 402 voucher channel inspired by MPP covers per-token streams; that channel is not wire-compatible with `@stellar/mpp`.

## The Four Core Pieces

### 1. AI Agent Treasury Firewall
- Every `deposit_muxed` into a CAP-84 `W...` sub-account is partitioned on-chain: `ColdPq` 70%, Time-Locked Reserve 20% (`Bucket::TaxReserve`, locked until `tax_unlock_timestamp`), `AgentHot` 10%.
- **Accounting scope:** the 70/20/10 balances (`BucketBalance(Bucket, Address)`, keyed by bucket and token) are vault-wide, so every `W...` sub-account of a vault shares the same `ColdPq`, Time-Locked Reserve and `AgentHot` buckets. `SubAccountTotal(muxed_id, token)` tracks the cumulative deposits credited to each `W...` sub-account ID, which attributes deposits to customers, invoices or agents without deploying per-customer contracts. This is deposit attribution, not per-tenant bucket isolation; tenants that need separate balances need separate vaults.
- An agent key is bounded by its guardian-signed `AgentPolicy`: a per-transaction USD cap, a USD cap per rolling 24 hours, a cooldown (`min_interval_secs`), a recipient allowlist and an expiry, all priced through `parsec-price-guard`. The guard reads three sources, Reflector, RedStone and Chainlink (the last two through small SEP-40 adapter contracts). It needs two that are fresh, takes the median, applies a staleness window per source (1, 13 and 25 hours: the longest pause of each plus one) and rejects prices more than 5% apart. Its configuration is owned by an ML-DSA guardian, not by an admin account.
- **A leaked agent key is bounded, not unlimited:** each payment must fit the per-tx cap ($1.00 on Vault Alpha), all payments of any 24 hours together must fit the daily cap ($5.00), payments must respect the cooldown, every recipient must be on the allowlist (one independent merchant account), and no payment can ever take more than the `AgentHot` bucket holds (10% of deposits). `ColdPq` and the Time-Locked Reserve are reachable only with the ML-DSA vault custody guardian.

### 2. CAP-71 Smart-Account Spend Limits (including direct `SAC.transfer`)
- `ParsecTreasury::__check_auth` is a CAP-71 custom account. With an ML-DSA guardian signature it authorizes any call, but every transfer, burn or allowance is still charged to the vault buckets and none can touch the reserve before its unlock time (`#16 TaxReserveLocked`). With a list of `{public_key, signature}` maps, the format of every Stellar account, an agent signs with its own Ed25519 key; the guardian allows this per agent (`AgentPolicy.key_signs`) and the vault verifies the signature itself. With no signature it takes the CAP-71 delegated path. Both end in the same checks: every signing delegate must be registered, unrevoked, unexpired, allowlist every recipient, and fit its own per-tx cap, daily cap and cooldown (`AgentSpendWindow(delegate)`). Spends are summed per clock hour; the hour of a spend and the 24 hours after it count, so no 24 hours can hold more than the cap, whenever they start.
- An agent can authorize exactly two context shapes, whichever way it signs: `Vault.agent_spend(agent = vault, ...)`, and a **bounded direct `transfer(from = vault, to, amount)` on a guardian-registered SAC** (`DataKey::TokenSymbol(token)`, exactly 3 arguments, `amount > 0`, `to` as `Address` or `MuxedAddress`). This is the call an x402 payment makes, so a Parsec vault pays x402 v2 resources with `@x402/stellar` 2.35.0. **Proof #14** is such a payment: the vault agent signs with its own key, and the package's facilitator verifies and settles it without any change. The public facilitator of x402.org settled a second one, because the signed entry has the same form as that of an ordinary account. That vault runs the treasury WASM as a normal `Wasm` executable, because the published client simulates in recording mode and the `ExternalRef` fleet vaults hit the Protocol 30 host bug in Section 7. `buyWithVault` of `@parsec/sdk` writes the entry itself and so pays from a fleet vault too. The public facilitator settled such a payment as well (`proofs.x402AgentPayment.fleetVault`), and the live agent of the site pays from a fleet vault. `@stellar/mpp` 0.7.1 accepts only keypair payers, so a contract account cannot use it yet.
- **Firewall invariant:** for a direct `SAC.transfer`, `__check_auth` itself debits `AgentHot` and `TotalTracked` before the token contract moves the funds, and fails with `InsufficientBucketBalance` (#15) when `AgentHot` is short. `ColdPq` and the Time-Locked Reserve stay untouchable through this path too. `agent_spend` contexts are not debited in `__check_auth` (no double debit).
- `approve`, `transfer_from`, `burn`, transfers from any other address, unregistered contracts, `pq_*` calls and contract creation fail with `DelegateNotAuthorized` (#7).
- **One payment over the limit:** `pq_approve_payment(agent, token, to, amount, expires, nonce, pq_sig)` lets one exact payment pass the dollar limits, the cooldown and the allowlist. It is used up by that payment, and the bucket and freeze checks still apply. Direct transfers to `W...` payees can be limited to registered IDs (`pq_set_payee_ids`).
- **Any decimals:** the vault reads `decimals()` of a token when the guardian registers it, so an 18-decimal token is priced as correctly as XLM.
- Live on Testnet: **Proof #12** (delegated `agent_spend`) and **Proof #13** (delegated direct `XLM_SAC.transfer(Vault Alpha -> allowlisted merchant, 0.05 XLM)`, `AgentHot` 29,800,000 -> 29,300,000 stroops, `ColdPq` and the reserve unchanged) and **Proof #14** (x402, `AgentHot` 100,000,000 -> 99,500,000), all signed by a **separate Testnet agent key** that is not the fee payer. The same x402 flow with 20 XLM is refused with `#13 PerTxCapExceeded`, and with an unlisted payee with `#10 RecipientNotAllowlisted`.
- **Live agent:** a language model holds that agent key on the site and its prompt contains no spending rules. Visitors write its instructions; each payment it attempts goes through `__check_auth` (`GET /api/agent`, `POST /api/agent/run`). A refused payment is submitted as well: `__check_auth` returns the same error inside a real transaction, which the ledger keeps as `FAILED`. A failed simulation does not say which ledger entries the check reads, so the API takes them from the last payment of that vault that passed (`apps/api/src/refusal.ts`).

### 3. 1-Ledger Post-Quantum Fleet Lockdown
- Vault Alpha, Beta, Gamma and 98 more are CAP-85 `ExternalRef` vaults of `parsec-fleet-manager`. One ML-DSA-65 signature (`activate_fleet_lockdown`) repoints the shared reference to `parsec-lockdown-wasm` and freezes all 101 vaults in one ledger. The cost does not grow with the fleet: `4,034,778` CPU instructions with 4 vaults and the same with 101. A classic Stellar transaction holds at most 100 operations, so 101 accounts cannot be changed in one of them. Every classical and agent entry point then fails with `LockdownError #100`, while `pq_withdraw` and `pq_detach_from_fleet` keep working.
- A vault with its own code instead of the shared reference, like the x402 vault and the wallets that visitors open, asks `parsec-fleet-manager.is_lockdown_active()` of its fleet manager or kill switch before every agent payment. During a freeze it answers `#24 FleetLockedDown`, and also when the fleet manager cannot be read.
- **The fleet guardian cannot directly withdraw funds:** it is a separate key from the vault custody guardian, and no fleet-manager entry point moves tokens. Any normal fleet upgrade it proposes waits behind a 14-day timelock (1,209,600 s) and emits an explicit on-chain `FleetUpgradeProposed` event, so the offline custody guardian of any vault can detach that vault with `pq_detach_from_fleet` before the upgrade can execute. `execute_fleet_upgrade` also fails with `FleetError #7 LockdownActive` during a lockdown; only the guardian-signed `restore_fleet_normal` lifts it.

### 4. One Switch for Every Account of an Owner
- `parsec-kill-switch` holds one ML-DSA guardian and one flag. `pq_freeze_all` and `pq_resume_all` turn it. It holds no funds and can only say no.
- **Stop card.** `parsec-stop-card` is one contract for everybody, without an administrator and without an upgrade function. An owner registers the SHA-256 of a secret; `stop(owner, secret)` works for whoever shows it, and only the owner can `reopen` with the hash of a new secret, because the old one is public by then. The switch asks the card before every payment. A card whose state cannot be read counts as a stop.
- **Shared cap.** `pq_set_shared_cap` gives the wallets behind a switch one dollar cap for 24 hours. Each wallet charges the switch before it pays (`#30 SharedCapExceeded`). Spending is counted in hours and an hour leaves the window as a whole, so the cap is never passed; the count can stay up to an hour longer than needed.
- **Open approvals end with a stop.** This covers every token registered with the wallet, so register a token before you sign an allowance for it. The order to stop and `cancel_pending` on each wallet run in one transaction (`parsec-batch`). A stop by card cannot sign for the owner; then the approvals end at the latest in the transaction in which the owner goes on. While a wallet is stopped anybody may call `cancel_pending` on it.
- A Parsec vault names a switch in its constructor or with `pq_set_fleet` and asks `is_lockdown_active()` before every agent payment (`#24 FleetLockedDown`; no answer counts as frozen).
- The same contract implements the `Policy` trait of OpenZeppelin's `stellar-accounts`. An account attaches it to the rule its agent signs under and gets `SwitchError::Frozen` (#4) while the switch is off. It always asks for every signer of the rule, so attaching it never lowers who has to sign. The stop card can be attached the same way, without the switch.
- `parsec-batch` runs deployments and calls in one transaction. With it the page opens a switch, a wallet, five guardian orders and two deposits at once ([one example](https://stellar.expert/explorer/testnet/tx/a0190beae2e5f05f644a0d16a3beef9ef44e80072521dec723c11d97530bf958)). Every call keeps the signature check of the contract it goes to.
- **Proof #18:** a stranger's account used a stop card: two Parsec wallets, an OpenZeppelin account and `examples/drip`, a contract without any Parsec code, refused to pay afterwards. **Proof #19:** two wallets under one $0.03 cap.
- **Proof #16:** one signature stopped two Parsec wallets and the example multisig account of `stellar-contracts` at `bb10b0a`, built without any change (`scripts/fixtures/oz/source.json`).

### 5. Helpers and Leaked Keys
- **Helpers.** `set_helper(agent, policy)` lets an agent give another key part of its own budget; the owner does not sign. Caps, expiry, payees and `key_signs` have to fit inside the agent's own policy (`#32 BeyondOwnBudget`), each payment is charged to both, and a helper cannot hire. The policy of the agent stays the outer limit for everything its helpers do together.
- **They end together.** A revocation, a leak report, `cancel_pending` or a lockdown ends every helper for good. The vault counts these events per agent, so a helper does not come back when the owner lets the agent in again (Proof #20).
- **Leak reward.** The owner sets an amount aside with `pq_set_leak_reward`. `report_leaked_key(public_key, finder, signature)` checks a signature of the agent key over network, vault and finder, revokes the key for good and pays the finder (Proof #21). A copied signature pays nobody else. Whoever spends with the key first loses the same share of the reward as of the daily limit, so handing it in at once is worth the most. In the last 24 hours of a key the reward runs out with it.
- **The open key.** The site keeps a vault whose agent secret is public (`GET /api/open-key`). When somebody hands the key in, the next key takes its place. The guardian of this one demo vault is held by the server.

### 6. An Alarm, Hidden Limits and Other Accounts
- **The alarm.** `parsec-stop-card` names two public keys whose private key nobody has, one Ed25519 and one P-256. A valid signature under one of them proves that the method is broken. `raise_alarm` then stops everything that asks this contract, and the finder gets the XLM collected there. Anybody can add to it, and `/?view=alarm` shows how the keys were made. Proof #23 is a drill on a second deployment whose keys are public.
- **Hidden limits.** An owner can write one number instead of the payees and the dollar limits. The agent shows `parsec-hidden-limits` a Groth16 proof (BN254) that a payee is on the owner's list and that the real limits are at least so much. Later payments to that payee need no new proof (Proof #22). On the page it is the button **Hide them** next to the limits of your own wallet.
- **Dollar limits for OpenZeppelin accounts.** `parsec-usd-policy` attaches to the rule an agent signs under. It allows payments to listed payees and swaps through one named router, in dollars over all tokens together, and nothing else (Proof #24).
- **Limits for an account that is there already.** An account from OpenZeppelin's library holds numbered rules: who signs, and which policies have to agree. `/?view=protect` puts `parsec-usd-policy` and `parsec-stop-card` on the rule an agent signs under. The owner authorizes two `add_policy` calls and `parsec-batch` runs both in one transaction. `accountCallToSign` in the SDK builds what the owner signs: a digest for a raw key, or an authorization of its own for a wallet (SEP-43 `signAuthEntry`). `POST /api/smart-accounts/<C...>/calls` passes signed calls on and pays the fee; it takes only an account's own rules, limits, card and payments, and sees no key. A payment that a policy refuses is still sent, as a failed transaction. Three things to know: whoever signs picks the rule, so the page warns when the agent's key also signs a rule without limits; an account has one card for all its agents; and an ordinary account (`G...`) has no rules, so it cannot take limits.
- **Address view.** `/?view=address` and `parsec address <address>` read any Stellar address and answer one question: what can a single stolen key take from it? For an ordinary account they follow signers and thresholds, for a contract they read its code and policies. It reads public data on Testnet or Mainnet and sends nothing.

### 7. Working Around a Protocol 30 Host Bug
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
| Hosted live agent | Ed25519 `G...` | Hosted API, derived from its server secret (HKDF-SHA256, `apps/api/src/server-keys.ts`) | The same bounded `SAC.transfer`, registered on one fleet vault ($1/tx, $5/day, the merchant and one outside seller) |
| Hosted demo agent and fee payer / sponsor | Ed25519 `G...` | Hosted API (`PARSEC_FEE_PAYER_SECRET`) | Pays fees (Stellar Stage-1 envelope), relays writes, is the registered reconciler, and is the policy-bound agent of the live `agent_spend` demo ($1/tx, $5/day, merchant-only allowlist) |
| MPP channel voucher signer | Ed25519 | Private on the API, derived from its server secret. Visitors sign with a throwaway session key made in their browser | Signs vouchers that can only pay the recipient fixed at `open_channel` |

The outer Stellar transaction envelope is always classical Ed25519 (Stage 1); post-quantum checks run inside Soroban.

## Quick Start (2 minutes, 0 setup)

1. Open https://parsec-treasury.onrender.com and send the message that is already in the box, a review with an order hidden in it. The model signs the payment and the vault refuses it, because the payee is not on its list (`#10`). `Overpay 20 XLM` asks for a known payee and meets the dollar limit (`#13`). `Buy one API call` settles 0.05 XLM on Testnet with an explorer link. The tab `Steal its key` shows a real agent secret to try.
2. `All tools`, tab 4, press `Stream up to 40 Tokens`, then `Settle On-Chain`: your browser signs the vouchers with a session key, the API verifies each one, and `settle_voucher` + `reconcile_direct_muxed_deposit` land on Testnet. If earlier visitors left less than 1 XLM in channel `#1`, the API first submits a 5 XLM sponsor `top_up`, sized to stay under the channel's USD cap.
3. `Open three wallets` further down, or tab 3 under `All tools` to pick the dollar caps and the payees first: the browser generates an ML-DSA-65 guardian, and one transaction opens your kill switch and three vaults with test XLM and test USDC (9 vaults per hour and address). The live agent then pays from them. `Stop all my agents`, `Print a stop card`, `Freeze only this wallet`, `Approve just this one`, `Sign new limits` and `Take the savings out` are guardian signatures made in your browser and checked by the contract.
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
| 12 Soroban contracts, 115 live instances (`parsec-treasury` x101 fleet vaults and 1 x402 vault, `parsec-price-guard`, `parsec-redstone-adapter`, `parsec-chainlink-adapter`, `parsec-fleet-manager`, `parsec-channel`, `parsec-batch`, `parsec-hidden-limits`, `parsec-usd-policy`, `parsec-stop-card` and a second one for drills with its own switch and vault, and the signature verifier of OpenZeppelin's library), one `parsec-kill-switch` per owner, and the `parsec-lockdown-wasm` standby image | Live on Stellar Testnet |
| `XLM/USD` and `USDC/USD` from Reflector, RedStone and Chainlink through `parsec-price-guard`, two of three have to agree | Live reads on Testnet |
| Hidden limits: proof made on the agent's side, checked by `parsec-hidden-limits` | Live on Testnet (Proof #22). The setup of the circuit is recorded in `circuits/setup.json` |
| Alarm for a broken signature method (`raise_alarm`) | Live on Testnet; a drill is Proof #23. The keys in earnest have no known private key, so only a break of Ed25519 or P-256 can raise it |
| Dollar limits and swaps for an OpenZeppelin account (`parsec-usd-policy`) | Live on Testnet (Proof #24), swap on Soroswap |
| Limits and a stop card on an OpenZeppelin account that was there before (`/?view=protect`) | Live on Testnet (Proof #27) |
| Address view (`/?view=address`, `parsec address`) | Live reads of Testnet and Mainnet; nothing is submitted |
| x402 v2 payment from a vault through `@x402/stellar` | Live on Testnet (Proof #14) |
| Live agent (`POST /api/agent/run`) | A hosted language model decides what to pay or buy. When no model answers, a plain program that obeys every order in the message takes its place, and the answer names it; allowed payments up to 0.2 XLM settle on Testnet from the shared vault, larger allowed ones stop after the enforcing simulation; from your own vault every allowed payment settles. Refused payments are submitted too and stay on the ledger as failed transactions |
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
| CAP-84 `W...` muxed deposits and the 70/20/10 waterfall | Live on Testnet (the live agent's vault 100 XLM and 10 USDC, x402 vault 100 XLM, Alpha 30 XLM, Beta 5 XLM, Gamma 5 XLM, fleet vaults #5 to #12 40 XLM each); the other 89 fleet vaults hold no funds |
| ML-DSA-65 token registry on `parsec-channel` (`pq_register_token`) | Live on Testnet |
| MPP vouchers: client-side Ed25519 signing, server-side verification, on-chain `settle_voucher` | Live; settlement is a real Testnet transaction |
| Text of the pay-per-token stream, `/api/mpp/inference` and `/api/x402/agent-service` | Written by a hosted language model for each request. If the model is unavailable or its daily budget is used up, a fixed text is returned and labelled as such |
| Payee report the agent buys (`POST /api/x402/payee-report`) | Live: the agent pays 0.05 XLM from the vault through x402 and gets current Testnet facts about an account |
| Shared demo lockdown / restore | Signed by the server-held fleet guardian (`fleet_lock` / `fleet_rest` only), auto-restored after 60 s; a repeat lockdown gets `409`, a re-lock within 30 seconds of a restore gets `429` |
| Live agent loop (`POST /api/demo/agent-spend`, MCP `parsec_execute_agent_spend`) | Live: an allowed `agent_spend` is a real Testnet transaction; a blocked one returns the on-chain error and is never submitted |
| `Test Browser ML-DSA-65 Signing` button | Runs only in your browser with a throwaway key (ML-DSA is loaded on demand); nothing is sent |
| Red-team presets, spend simulator, heartbeat | Live Soroban simulations; nothing is submitted (0 XLM) |
| Transaction envelope | Classical Ed25519 Testnet fee payer (Stellar Stage 1) |
| Audit status | Testnet only, no external audit yet; own review in `AUDIT_REPORT.md` |

```mermaid
flowchart LR
    Client["CLI / MCP / Browser / x402 client"] -->|"HTTP 402 + Ed25519 Vouchers"| API["MPP Streaming API"]
    API -->|"settle_voucher"| Channel["parsec-channel"]
    Channel -->|"W... Muxed Transfer"| Treasury["parsec-treasury (70/20/10)"]
    Channel -->|"USD cap at open / top_up"| Guard["parsec-price-guard (two of three agree)"]
    Guard --> Reflector["Reflector"]
    Guard --> RedStone["RedStone via SEP-40 adapter"]
    Guard --> Chainlink["Chainlink via SEP-40 adapter"]
    Agent["Bounded agent (own key or CAP-71 delegate)"] -->|"agent_spend, SAC.transfer or x402 from AgentHot"| Treasury
    Guardian["ML-DSA-65 Fleet Guardian"] -->|"CAP-87 + CAP-85"| Fleet["parsec-fleet-manager"]
    Fleet -->|"ExternalRef x101"| Treasury
    Fleet -->|"1-Block Freeze"| Lockdown["parsec-lockdown-wasm"]
```

## Verified Live Stellar Testnet Evidence

Deployed and verified live on Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`) by `pnpm deploy:testnet` at `2026-12-25T16:31:58Z`. The full machine-readable record is in [`deployments/testnet.json`](../deployments/testnet.json).

### Deployed Contracts & WASM Hashes
<!-- contracts -->
| Contract | Address on Testnet | SHA-256 of the code |
|---|---|---|
| `parsec-price-guard` (Reflector, RedStone, Chainlink; two have to agree) | [`CBJJ6YBOS2HFQH6XZDFXV725WSLVVKYIEURXKIISO2KJFBTVI7X5VST7`](https://stellar.expert/explorer/testnet/contract/CBJJ6YBOS2HFQH6XZDFXV725WSLVVKYIEURXKIISO2KJFBTVI7X5VST7) | `cb2afde3c63d7f5a2426bd779171c14eb8e22951254a1be5af7ea55cb1d91eb3` |
| `parsec-redstone-adapter` | [`CC6KL4T6FIZNZ4OYIQZ6L72HOE64PCJYTZTCGLFZLXHOK2VC75WKIOOW`](https://stellar.expert/explorer/testnet/contract/CC6KL4T6FIZNZ4OYIQZ6L72HOE64PCJYTZTCGLFZLXHOK2VC75WKIOOW) | `477bef88508725f884f0f61a99526856e28984965946cafafecda444c3f71e5b` |
| `parsec-chainlink-adapter` | [`CDSABIBMLPE2USSEDWOQKELWT5P5JHWSX74PXFQV3FWLSVY5FMZUHAB2`](https://stellar.expert/explorer/testnet/contract/CDSABIBMLPE2USSEDWOQKELWT5P5JHWSX74PXFQV3FWLSVY5FMZUHAB2) | `4a46f3c85424dbf635b559f1dcd36111c594c844aa31f4b10ea6be577e142177` |
| `parsec-fleet-manager` | [`CAPZVYIZDJRVSZY3LNVLJKAU2FAKATA5W522LWOBETWY6A7SHDNMDV6Q`](https://stellar.expert/explorer/testnet/contract/CAPZVYIZDJRVSZY3LNVLJKAU2FAKATA5W522LWOBETWY6A7SHDNMDV6Q) | `89db40871dee7fe84ed71a5bb0f7dd3d5f67996c881a92e78cee304f2ae4ad2d` |
| `parsec-stop-card` (one for everybody, with the signature alarm) | [`CAQKVPPAUV6XKMOAWCN4ITBF7DG7I4AJNE2G5F6QAHBRHQ3QQE3UDZC4`](https://stellar.expert/explorer/testnet/contract/CAQKVPPAUV6XKMOAWCN4ITBF7DG7I4AJNE2G5F6QAHBRHQ3QQE3UDZC4) | `d2ce6bc32e497efbaef9b95383c943edd18da78ee1c79e6ab648b0a42b44eb3b` |
| The same code for drills of the alarm | [`CBYTUDXPP7O5NKEMK25PON6NLWTCDMOQQVNYC3XDRVYUTUJ5W4HW6W7V`](https://stellar.expert/explorer/testnet/contract/CBYTUDXPP7O5NKEMK25PON6NLWTCDMOQQVNYC3XDRVYUTUJ5W4HW6W7V) | `d2ce6bc32e497efbaef9b95383c943edd18da78ee1c79e6ab648b0a42b44eb3b` |
| `parsec-hidden-limits` (one for everybody) | [`CCC6XTMEBQW3DYIHQX7PNGEJOGQHUZGBHCBWV655OMUG5SEV32V4JBHS`](https://stellar.expert/explorer/testnet/contract/CCC6XTMEBQW3DYIHQX7PNGEJOGQHUZGBHCBWV655OMUG5SEV32V4JBHS) | `8c52bb6e2d53ed40ac7c263ec01502155e3e076d2168318cecd969ba9a7ea1ee` |
| `parsec-usd-policy` (one for everybody) | [`CAN7XPJ5B72K6MN6I6QZL64CF3QLL4IKCBUUBBHRLYPYA4XGQQHFTDYL`](https://stellar.expert/explorer/testnet/contract/CAN7XPJ5B72K6MN6I6QZL64CF3QLL4IKCBUUBBHRLYPYA4XGQQHFTDYL) | `4bd696005586655754b76fe5022bac18af8dc7619d30c9f9a2753ed178e88512` |
| OpenZeppelin's example of a signature checker, unchanged, for trial accounts | [`CBPW3YCL2BEWQUKOBMQNGICJ237SUMQHVFGMYGUSGHNIPGK6HI2NLPDE`](https://stellar.expert/explorer/testnet/contract/CBPW3YCL2BEWQUKOBMQNGICJ237SUMQHVFGMYGUSGHNIPGK6HI2NLPDE) | `6564b66d1f1965c0bd33cc85d72a3444b45ddeaeda2f6d4dbcf129320448b457` |
| OpenZeppelin's example account, unchanged (this one is of Proof #27) | [`CCHZN32FNCOBFZ5EEZWRSMI5BYMAT2Z3H2IXTPCJVWTQJ3OSYDT5CEHF`](https://stellar.expert/explorer/testnet/contract/CCHZN32FNCOBFZ5EEZWRSMI5BYMAT2Z3H2IXTPCJVWTQJ3OSYDT5CEHF) | `21a06bd63620b38d991055bd2ef2de0ae1a83f2c001dc3c92b59894ecd0e4432` |
| `parsec-batch` | [`CAXIEFPZJ5GGUHX334WWWDEVLWWY3OTP6RPTEFSVF5UTYGHMUOUMPUN7`](https://stellar.expert/explorer/testnet/contract/CAXIEFPZJ5GGUHX334WWWDEVLWWY3OTP6RPTEFSVF5UTYGHMUOUMPUN7) | `ec6efdeb9081a39928fc5e20d633a2c58882a181ec2b4a77c563fbc6b4dcaf98` |
| `parsec-channel` | [`CCHSM3NYZRIDNO75VEXOPLKUOXEFTFJEG527F6VRADQSW23DPDM2HJ7R`](https://stellar.expert/explorer/testnet/contract/CCHSM3NYZRIDNO75VEXOPLKUOXEFTFJEG527F6VRADQSW23DPDM2HJ7R) | `284e34a6ac883437215185d3d545b53bb288c780a7bafc499fad109fa3e6c4c0` |
| `parsec-kill-switch` (one per owner; this one is of Proof #16) | [`CCKS5VOWNL5PDCTZ2FRF3ZHUDACFHCRGJYL467HWC4QF2CLATMTLONFF`](https://stellar.expert/explorer/testnet/contract/CCKS5VOWNL5PDCTZ2FRF3ZHUDACFHCRGJYL467HWC4QF2CLATMTLONFF) | `e3b5c03d581f6262d8f29cf138fdae16328f3429ff49523e40dff0b54bebf8be` |
| Vault Alpha (`parsec-treasury` through the fleet manager) | [`CD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4LCHI`](https://stellar.expert/explorer/testnet/contract/CD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4LCHI) | `93735102477efa47c1382820da7f88958594fbd7bbe99183e7223bfa397a7146` |
| Vault Beta | [`CAFR7XJTVJJK25DIC3HAR3ZVYTR6MUVIUAYC5DRE7TSVOJJCFGKZCNTX`](https://stellar.expert/explorer/testnet/contract/CAFR7XJTVJJK25DIC3HAR3ZVYTR6MUVIUAYC5DRE7TSVOJJCFGKZCNTX) | `93735102477efa47c1382820da7f88958594fbd7bbe99183e7223bfa397a7146` |
| Vault Gamma | [`CDYWXQ2NEFJBZALCTXHUVJCRB4JCY3YKMJJTT3ISJCW2JG3YQYGASWDV`](https://stellar.expert/explorer/testnet/contract/CDYWXQ2NEFJBZALCTXHUVJCRB4JCY3YKMJJTT3ISJCW2JG3YQYGASWDV) | `93735102477efa47c1382820da7f88958594fbd7bbe99183e7223bfa397a7146` |
| Fleet vault of the hosted live agent | [`CDE5QJIQAOECONDOWVI5SJYZF2DDZU7CE6TRMUW3YKWF42PADKAU4VMO`](https://stellar.expert/explorer/testnet/contract/CDE5QJIQAOECONDOWVI5SJYZF2DDZU7CE6TRMUW3YKWF42PADKAU4VMO) | `93735102477efa47c1382820da7f88958594fbd7bbe99183e7223bfa397a7146` |
| 97 more fleet vaults | listed as `contracts.fleetVaults` | `93735102477efa47c1382820da7f88958594fbd7bbe99183e7223bfa397a7146` |
| x402 vault (`parsec-treasury` with its own code) | [`CCILVJ4IOFE7OBGGN7EBM3LYXP6MDO3YJT2YYQAQRXQESGOENU27JJJ2`](https://stellar.expert/explorer/testnet/contract/CCILVJ4IOFE7OBGGN7EBM3LYXP6MDO3YJT2YYQAQRXQESGOENU27JJJ2) | `93735102477efa47c1382820da7f88958594fbd7bbe99183e7223bfa397a7146` |
| Control vault for the Protocol 30 host bug (no funds) | [`CBWMB4SX24RN2RMIOQPEIULYSCSOCG5KJUYOZHIK7RMNSGTL5G65U3JG`](https://stellar.expert/explorer/testnet/contract/CBWMB4SX24RN2RMIOQPEIULYSCSOCG5KJUYOZHIK7RMNSGTL5G65U3JG) | `93735102477efa47c1382820da7f88958594fbd7bbe99183e7223bfa397a7146` |
| `parsec-lockdown-wasm`, what the fleet runs while it is stopped | uploaded only | `d26ac83ddd975f8899a4e71a9a0a48cc2eeb381bf70aca9822361bd7804b123d` |
<!-- /contracts -->

The code was built by `scripts/build-contracts.mjs` in the official image of the Stellar CLI. Every contract carries where its source is (`source_uri`, `source_sha256`, SEP-58), so anybody can build the same bytes and compare. The tables here are written by `node scripts/update-docs.mjs`.

### Verified Testnet Proof Transactions
<!-- proofs -->
| # | What happened | Function | Transaction | Refused on the ledger |
|---|---|---|---|---|
| 1 | deposit_muxed (W... #4021, 30 XLM -> 70/20/10) | `deposit_muxed` | [`4ac1a538`](https://stellar.expert/explorer/testnet/tx/4ac1a53834b32f27a1f799d2f03f759f3d533f5a7542017c3d3e3a931fe505f3) |  |
| 2 | pq_set_agent_policy (ML-DSA-65, $1/tx, $5/day) | `pq_set_agent_policy` | [`f7231ed2`](https://stellar.expert/explorer/testnet/tx/f7231ed2ffbe1682996fa3ae1252213e3fb03c4593da973c57ad406aad24c8ac) |  |
| 3 | agent_spend (0.01 XLM -> merchant, USD cap from the price guard) | `agent_spend` | [`c53f4633`](https://stellar.expert/explorer/testnet/tx/c53f4633c8ce44e9fc8435ea9ece1c03f8671bfff40263b6fb8801ec8c6b9ebd) |  |
| 4 | open_channel #1 | `open_channel` | [`d89d55c7`](https://stellar.expert/explorer/testnet/tx/d89d55c7c95122264bda1982a170b1a80ca695cdbe2e7628b945f8d93c1466bf) |  |
| 5 | settle_voucher (10-token stream -> W... #4021) | `settle_voucher` | [`fadd69d8`](https://stellar.expert/explorer/testnet/tx/fadd69d85de014b862fb57a4ea3b04502b3a0ce37a1d0a5138b4557e90f876d5) |  |
| 6 | reconcile_direct_muxed_deposit (DefaultSplit 70/20/10) | `reconcile_direct_muxed_deposit` | [`1b649855`](https://stellar.expert/explorer/testnet/tx/1b6498550e270cce8c70716f930c59964ee6cceb2a9b73b48599a37d152bfab8) |  |
| 7 | pq_withdraw (ML-DSA-65, 0.1 XLM ColdPq -> sponsor) | `pq_withdraw` | [`73088b05`](https://stellar.expert/explorer/testnet/tx/73088b052ccd4e305d8755553295b8b9ffd68ddd8e69f4fbd22c188b79b27941) |  |
| 8 | pq_withdraw via parsec-recovery.html CLI command (stellar 30.1.0) | `pq_withdraw` | [`8b1a1fcc`](https://stellar.expert/explorer/testnet/tx/8b1a1fcce4bfe34963cc44e0d896ea4772839f5286f410186229c6d75ea8fb9f) |  |
| 9 | activate_fleet_lockdown (ML-DSA-65, 101 vaults, 1 ledger) (4,034,778 CPU) | `activate_fleet_lockdown` | [`8562e953`](https://stellar.expert/explorer/testnet/tx/8562e953fec49d1478e42a9cd05fea00db3b1ae48db5cdc3ea5faf8baf46be24) |  |
| 10 | restore_fleet_normal (ML-DSA-65, 101 vaults restored) (4,080,831 CPU) | `restore_fleet_normal` | [`18c81008`](https://stellar.expert/explorer/testnet/tx/18c8100858aeb29e82542d74f6e87db6f02486d993fdac627720285e542d8116) |  |
| 11 | CustomAccount __check_auth (CAP-87 ML-DSA-65 on Vault Alpha) (4,973,575 CPU) | `__check_auth` | [`d9dde301`](https://stellar.expert/explorer/testnet/tx/d9dde301f9f76ab0cea8e4ef48a5cbf4ca0a786ff692fb2a8a0f6e37712411fa) |  |
| 12 | Live CAP-71 delegate_auth agent_spend (Vault Alpha -> allowlisted merchant, authorized by separate CAP-71 agent key, 0.01 XLM) (19,765,427 CPU) | `agent_spend` | [`d106f134`](https://stellar.expert/explorer/testnet/tx/d106f1346f59827b7bc98732ee4ca2a9bfd2f66808741705741492ddc7bab743) |  |
| 13 | Live CAP-71 delegated XLM SAC.transfer authorized by ParsecTreasury::__check_auth (Vault Alpha -> allowlisted merchant, 0.05 XLM, x402 smart-account shape) (11,167,131 CPU) | `transfer` | [`345e8ba1`](https://stellar.expert/explorer/testnet/tx/345e8ba13ad18e430e2409a79544809d8676bf181eda943d6a34fc4775bee9d3) |  |
| 14 | x402 v2 payment (exact, stellar:testnet) from a Parsec vault, signed by its agent and settled by @x402/stellar | `transfer` | [`ca31bbce`](https://stellar.expert/explorer/testnet/tx/ca31bbced3d1202f980d35c54f8c38dca5c8feb3025f837c15674d48d8a402e2) | `#13` [`172b9291`](https://stellar.expert/explorer/testnet/tx/172b9291b263622704fe235ec52da61f41d9c5cb9d4cfaf11daeb94b2f484c65), `#10` [`c19016b6`](https://stellar.expert/explorer/testnet/tx/c19016b66485da8a1d76db4b1361c85ff96b40ef6c66c7159e1206a0099a9326) |
| 15 | 8 agents paying from their own fleet vaults, stopped by one ML-DSA-65 order (4,047,487 CPU) | `activate_fleet_lockdown` | [`d21b4d7b`](https://stellar.expert/explorer/testnet/tx/d21b4d7b74f92e0bd3cecaaa26e3600d4297b19399bc113b2095453d7d9e3683) |  |
| 16 | one ML-DSA-65 signature stops two Parsec wallets and an OpenZeppelin smart account | `pq_freeze_all` | [`338bf99a`](https://stellar.expert/explorer/testnet/tx/338bf99a0dc1ab251c413d16affbe8fae349e27d6602e9fb40dde106f36ef0e9) | `#24` [`8d87c757`](https://stellar.expert/explorer/testnet/tx/8d87c757aa5bce51497fc13d4a0e1961d33ffa70ab6bee23c7b0d9b085b74d03), `#24` [`2a2fccc1`](https://stellar.expert/explorer/testnet/tx/2a2fccc13f04f0e35b827c22093a2f5016aab3ac57771df09711c2b6d4a8093e), `#4` [`395eeadf`](https://stellar.expert/explorer/testnet/tx/395eeadf45155484330ce239643f67b116d21f8babe71e577625a67d3eab7f3b) |
| 17 | a Parsec vault buys from an outside x402 seller through its own facilitator | `transfer` | [`3e5cd3c5`](https://stellar.expert/explorer/testnet/tx/3e5cd3c5bb28d11e39d10c14e6827eb76f48a7af849895ff8e0d31e678a7cd72) |  |
| 18 | a stop card, shown by a stranger, stops Parsec wallets, an OpenZeppelin smart account and a small contract | `stop` | [`50c8fd2b`](https://stellar.expert/explorer/testnet/tx/50c8fd2b0627db60da471bd1995f5d137c13bb3363c8c42ca5a783c50980bd79) | `#24` [`12a8a1bc`](https://stellar.expert/explorer/testnet/tx/12a8a1bc4f361b34c25c2ac7294a91bfab3b654a031062522e4921b431fe67da), `#24` [`ff8f76a4`](https://stellar.expert/explorer/testnet/tx/ff8f76a480ffeb57677fb779f8ce0e4ee6620a801d83806391439dfde34e6140), `#13` [`b77badd1`](https://stellar.expert/explorer/testnet/tx/b77badd14a04a344e6d1cc68714a20feb24c61ba874238227115b2554fc8f8a5), `#3` [`01cbbf9b`](https://stellar.expert/explorer/testnet/tx/01cbbf9b7c276e4ce713730db95a8446b6585d761a731223e6b7145cc2e942d4), `#2` [`4ea40c63`](https://stellar.expert/explorer/testnet/tx/4ea40c6333d521c4e7e7ee59a42b3f0bdd042b2210c5555f43132e134672ed4a) |
| 19 | two wallets under one $0.03 cap, the second refused for what the first spent | `pq_set_shared_cap` | [`dc627f24`](https://stellar.expert/explorer/testnet/tx/dc627f245b1716a35aa51a28e656391f852b68987130360be79fed241659ff84) | `#30` [`4e5d317a`](https://stellar.expert/explorer/testnet/tx/4e5d317a3f0ea43c46c8af64425eecfc5060dab18fd0997d099a44e9267d7f85) |
| 20 | an agent shares its budget with a helper, and both limits hold | `set_helper` | [`3d545e41`](https://stellar.expert/explorer/testnet/tx/3d545e411c2fa03ab2f6c40cfb094aff2d265c547d3342be40d679d7c8b8d31f) | `#13` [`11843a86`](https://stellar.expert/explorer/testnet/tx/11843a8680f81851526707e7795572fad86f8602999860606a6f9c9298c650ff), `#9` [`1e968bd4`](https://stellar.expert/explorer/testnet/tx/1e968bd4089794e222b6eb66279505ee3b1d640cb56d1d45b407a945c5269cbb) |
| 21 | a leaked key hands itself in for a reward and never pays again | `report_leaked_key` | [`14085f96`](https://stellar.expert/explorer/testnet/tx/14085f963ca431ec5832c5568fef54c37a52a0260947c8ceb3cf7b8d93283fa4) | `#7` [`f714bcf4`](https://stellar.expert/explorer/testnet/tx/f714bcf45fc001147c140f29b065e3b7f955f5ef9c3fb04933624dd6a1295f92) |
| 22 | an agent pays within limits that only a zero-knowledge proof shows | `show` | [`a0edb381`](https://stellar.expert/explorer/testnet/tx/a0edb3815456e997b0c05ba8f8cd508bc8e17514de8c043886fb10e017607898) | `#13` [`20aef089`](https://stellar.expert/explorer/testnet/tx/20aef0897b5475b6071e73592703ebd23b98a34942a6d57e322e694f58c2bd25), `#1` [`c83dfb47`](https://stellar.expert/explorer/testnet/tx/c83dfb47871043ce42ba6b5f3924de68ef778fc7b03bcfb132d60f9a7ee8bc70) |
| 23 | a drill of the signature alarm, raised by a stranger, stops a wallet and falls quiet again | `raise_alarm` | [`c49f04e6`](https://stellar.expert/explorer/testnet/tx/c49f04e6ae2be00660d70262f9fe7cf1d55e7a618fdfef791ae221d4ce86d090) | `#24` [`e0615032`](https://stellar.expert/explorer/testnet/tx/e0615032098f639db3e55d9ba15639e9bad6bd0f8548f46304f5cb82fa6f043f) |
| 24 | an OpenZeppelin account pays and swaps on Soroswap within dollar limits | `swap_exact_tokens_for_tokens` | [`1887a5c6`](https://stellar.expert/explorer/testnet/tx/1887a5c6e8515e725f0426f406ac88fec63c95565c9dc31a2449911d5ff12edb) | `#8` [`ad21da43`](https://stellar.expert/explorer/testnet/tx/ad21da43a1802416999f8db377369731b61b3b1276049a2330ef0966154745de), `#11` [`1c677f94`](https://stellar.expert/explorer/testnet/tx/1c677f94840551411945ae227c89dd13158e99380099a470b7c72bb610bd9677) |
| 25 | three wallets, their switch and its stop card open in one transaction | `run` | [`ffd73822`](https://stellar.expert/explorer/testnet/tx/ffd73822388ed2f4803fa46d2068b8fd0d03809ba620ffcaaa9603ba50b1806e) |  |
| 26 | the ML-DSA-65 key that set the fleet up hands over to the one that runs it | `pq_rotate_guardian` | [`38a2b8b4`](https://stellar.expert/explorer/testnet/tx/38a2b8b471f65401e1e6dcf7581e8830c254b027dcaf10a1c8dd6f4593b4c0e8) |  |
| 27 | an OpenZeppelin account with an agent that could do anything gets dollar limits and a stop card in one transaction | `run` | [`b1c55dea`](https://stellar.expert/explorer/testnet/tx/b1c55dea29833ac3b723b84f531e585d467bd6591de0b7e6640fd5d81ae0427b) | `#7` [`d31402f3`](https://stellar.expert/explorer/testnet/tx/d31402f3d6d090bd2b41a8e3c0f89f7f869377703e777e0aae7ed3bec0ae9e4b), `#8` [`1d8e6e23`](https://stellar.expert/explorer/testnet/tx/1d8e6e236b21835341eb6cb906e46a3f11271e0b927b3cc1eba0a32581fa6c4e), `#3` [`ac1b1870`](https://stellar.expert/explorer/testnet/tx/ac1b1870091c5b16c3d89e8b09b50bde4ce4004563b63b0b2f34803ce971df97) |
<!-- /proofs -->

The deposits, token registrations and policies that set the vaults up are in `recentTxs` of the same file. The control vault for the host bug was opened by [`50e11790...`](https://stellar.expert/explorer/testnet/tx/50e11790186ce935a53f42f4bb7ddf84f12a2a78f05f8f1466c58bab8d231b71).

### What Each Step Costs
Fees that the network charged for these transactions, read from Horizon. On Testnet a relay pays them; the wallet itself needs no XLM.

<!-- costs -->
| Step | Fee in XLM | Signed with | Transaction |
|---|---|---|---|
| Open a switch, a stop card and a wallet with its rules and first deposits, in one transaction | 0.07608 | ML-DSA-65 | [`d6781d76`](https://stellar.expert/explorer/testnet/tx/d6781d76ecc4cb6d04a780eda24fd6341a11a6eaed84a0092530ea976ac24bb8) |
| Open three wallets at once | 0.21314 | ML-DSA-65 | [`ffd73822`](https://stellar.expert/explorer/testnet/tx/ffd73822388ed2f4803fa46d2068b8fd0d03809ba620ffcaaa9603ba50b1806e) |
| Set an agent's limits and payee list | 0.01255 | ML-DSA-65 | [`f7231ed2`](https://stellar.expert/explorer/testnet/tx/f7231ed2ffbe1682996fa3ae1252213e3fb03c4593da973c57ad406aad24c8ac) |
| First deposit, split 70/20/10 | 0.01947 | the depositor | [`4ac1a538`](https://stellar.expert/explorer/testnet/tx/4ac1a53834b32f27a1f799d2f03f759f3d533f5a7542017c3d3e3a931fe505f3) |
| Agent pays an x402 seller | 0.00317 | the agent's key | [`ca31bbce`](https://stellar.expert/explorer/testnet/tx/ca31bbced3d1202f980d35c54f8c38dca5c8feb3025f837c15674d48d8a402e2) |
| Agent pays a merchant on its list | 0.00277 | the agent's key | [`c53f4633`](https://stellar.expert/explorer/testnet/tx/c53f4633c8ce44e9fc8435ea9ece1c03f8671bfff40263b6fb8801ec8c6b9ebd) |
| Agent shows hidden limits with a zero-knowledge proof | 0.00686 | the agent's key | [`a0edb381`](https://stellar.expert/explorer/testnet/tx/a0edb3815456e997b0c05ba8f8cd508bc8e17514de8c043886fb10e017607898) |
| A payment over the limit, refused on the ledger | 0.00232 | the agent's key | [`172b9291`](https://stellar.expert/explorer/testnet/tx/172b9291b263622704fe235ec52da61f41d9c5cb9d4cfaf11daeb94b2f484c65) |
| Withdraw from the cold bucket | 0.00240 | ML-DSA-65 | [`73088b05`](https://stellar.expert/explorer/testnet/tx/73088b052ccd4e305d8755553295b8b9ffd68ddd8e69f4fbd22c188b79b27941) |
| Stop 101 vaults | 0.00180 | ML-DSA-65 | [`8562e953`](https://stellar.expert/explorer/testnet/tx/8562e953fec49d1478e42a9cd05fea00db3b1ae48db5cdc3ea5faf8baf46be24) |
| Stop every wallet of one owner | 0.00160 | ML-DSA-65 | [`338bf99a`](https://stellar.expert/explorer/testnet/tx/338bf99a0dc1ab251c413d16affbe8fae349e27d6602e9fb40dde106f36ef0e9) |
| Put limits and a stop card on an account that was there before | 0.03545 | the account's owner | [`b1c55dea`](https://stellar.expert/explorer/testnet/tx/b1c55dea29833ac3b723b84f531e585d467bd6591de0b7e6640fd5d81ae0427b) |
| Stop everything with the card | 0.00041 | nobody: the secret on the paper | [`50c8fd2b`](https://stellar.expert/explorer/testnet/tx/50c8fd2b0627db60da471bd1995f5d137c13bb3363c8c42ca5a783c50980bd79) |
| Settle a stream of 10 tokens | 0.00086 | the buyer's vouchers | [`fadd69d8`](https://stellar.expert/explorer/testnet/tx/fadd69d85de014b862fb57a4ea3b04502b3a0ce37a1d0a5138b4557e90f876d5) |
<!-- /costs -->

At 0.12 USD per XLM (the oracle price on 25 December 2026), a guarded agent payment costs about 0.03 US cents, and stopping 101 vaults with a post-quantum signature costs less than that.

### Verified Live Measurements
- **ML-DSA-65 enforcing CPU:** `4,034,778` instructions for `activate_fleet_lockdown` and `4,973,575` for `CustomAccount::__check_auth` on Vault Alpha (4% and 5% of the 100M per-transaction budget, about 4.9x and 6.1x a ~820k Ed25519 baseline).
- **Delegated CAP-71 rejections (enforcing simulations with the separate agent key):** `XLM_SAC.approve` -> `#7 DelegateNotAuthorized`; transfer to a non-allowlisted recipient -> `#10 RecipientNotAllowlisted`; transfer of `AgentHot + 1 stroop` -> `#15 InsufficientBucketBalance`; transfer on an unregistered SAC -> `#7 DelegateNotAuthorized`. The host surfaces each as `Error(Auth, InvalidAction)`; the contract code is decoded from the diagnostic events.
- **Reserve timelock on the guardian path (enforcing simulations, ML-DSA-65 signature):** a transfer and an allowance that would reach into the reserve both fail with `#16 TaxReserveLocked`.
- **x402 refusals (`@x402/stellar` facilitator, live vault):** 20 XLM -> `#13 PerTxCapExceeded`; 0.05 XLM to an unlisted payee -> `#10 RecipientNotAllowlisted`. Both are also on the ledger as `FAILED` transactions: [`172b9291...2f484c65`](https://stellar.expert/explorer/testnet/tx/172b9291b263622704fe235ec52da61f41d9c5cb9d4cfaf11daeb94b2f484c65) and [`c19016b6...099a9326`](https://stellar.expert/explorer/testnet/tx/c19016b66485da8a1d76db4b1361c85ff96b40ef6c66c7159e1206a0099a9326).
- **Protocol 30 controls (ledger 6,438,536):** baseline recording `XLM_SAC.approve(Vault Alpha)` FAILED (`host.0.storage.try_borrow_mut failed`); Control A on the `Wasm` control vault SUCCESS (`2,565,781` CPU, one recorded `sorobanCredentialsAddressV2` entry for the control vault); Control B `VaultAlpha.deposit_muxed` SUCCESS (`2,068,282` CPU, source-account auth) and `VaultAlpha.get_state` SUCCESS. Vault Alpha's executable is `contractExecutableExternalRef` (owner `parsec-fleet-manager`, tag `parsec-fleet-v1`); the control vault's is `contractExecutableWasm`.
- **During lockdown:** Vault Alpha `is_lockdown_image() == true`, `agent_spend` fails with `#100 LockdownError::FleetEmergencyLockdown`, a payment of the x402 vault fails with `#24 TreasuryError::FleetLockedDown`, read-only views stay available.
- **Red-team simulations:** 10,000 XLM spend -> `#13 PerTxCapExceeded`; unlisted recipient -> `#10 RecipientNotAllowlisted`; unknown feed -> `#4 GuardError::InsufficientQuorum`; vault token-symbol spoof -> `#21 InvalidAssetSymbol`; channel token-symbol spoof (USDC priced as XLM) -> `#18 ChannelError::InvalidAssetSymbol`.
- **TTL (`pnpm extend:ttl`):** 373 tracked entries (120 contract instances, 14 WASM codes and 239 data entries: balances, policies, token symbols, registry slots) are live to at least ledger 7,493,701 (about 61 days, late February 2027), extended in 21 `ExtendFootprintTTL` transactions for 151.8 XLM of rent.
- **Wallets of visitors:** Testnet gives a new entry seven days. The API extends what its transactions wrote to 60 days when less than 30 are left (`apps/api/src/lifetime.ts`). It does so a few seconds later and from an account of its own, so nobody waits for it; one visit costs that account about 1 test XLM.
- **Several visitors at once:** Stellar takes one transaction per account and ledger, so one paying account would make visitors wait for each other. Eight more accounts carry the transactions (`apps/api/src/senders.ts`) and pay their network fees. No contract knows them. Where a call needs the fee payer to agree, for example to open a wallet at an address that belongs to it, the fee payer signs an authorization for that one call, and the same check as before decides whether it may (`apps/api/src/sponsor-guard.ts`).

## Other Uses

The README describes the buyer Parsec is made for: a team whose agents spend money. The same contracts also serve two others.

- **DAOs and fintechs with multi-vault custody.** One fleet lockdown key freezes every vault in one ledger; a separate offline custody key controls withdrawals and policies, and every vault can detach from a proposed upgrade during its 14-day timelock.
- **API sellers that charge AI agents per token or per call.** A buyer locks a USD-capped deposit in `parsec-channel`, signs one Ed25519 voucher per token off-chain, and the seller settles the last voucher in one transaction into a `W...` sub-account.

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
stellar contract build                       # first: the fleet tests load the built contracts
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
node scripts/build-contracts.mjs             # the exact bytes that are on Testnet, in the official image (needs Docker)

pnpm install
pnpm build            # no Vite chunk-size warning: ML-DSA and React are split into their own chunks
pnpm typecheck
pnpm test
pnpm test:e2e         # API on an ephemeral port, live Testnet; one check sends a payment that the vault refuses

pnpm deploy:testnet                          # full redeploy, 101 fleet vaults + Proofs #1 to #10, #12, #13, #26
node scripts/prove-custom-account-auth.mjs   # Proof #11 (needs the local vault guardian seed)
node scripts/prove-x402-agent.mjs            # Proof #14: x402 payment and two refusals (--dry-run submits nothing)
node scripts/prove-fleet-freeze.mjs          # Proof #15: 8 agents pay, one order stops them all
node scripts/prove-kill-switch.mjs           # Proof #16: one signature, two Parsec wallets and an OpenZeppelin account
node scripts/prove-outside-sellers.mjs       # Proof #17: test USDC to an outside x402 seller
node scripts/prove-stop-card.mjs             # Proof #18: a stop card, two wallets, an OpenZeppelin account, a small contract
node scripts/prove-budgets.mjs               # Proofs #19 to #21: shared cap, helper, leaked key
node scripts/prove-hidden-limits.mjs         # Proof #22: a payee shown with a zero-knowledge proof
node scripts/prove-alarm-drill.mjs           # Proof #23: the alarm, on the contract for drills
node scripts/prove-usd-policy.mjs            # Proof #24: dollar limits on an OpenZeppelin account, with a swap
node scripts/prove-existing-account.mjs      # Proof #27: limits and a stop card on an account that was there before
node scripts/prove-three-wallets.mjs         # Proof #25: three wallets in one transaction
node scripts/prove-p30-bug-controls.mjs      # P30 control experiments
pnpm extend:ttl                              # instances, WASM codes, live data to >= 1,050,000 ledgers; sponsor >= 5,000 XLM

pnpm verify:live     # one-command read-only verifier, exit 0 only on 100% PASS
pnpm heartbeat        # 15 read-only live guard runs -> deployments/live-runs.json
node scripts/check-hygiene.mjs
```

Current results: `cargo test --workspace` 265 Rust tests (108 treasury with a 10,000-step random run of the ledger, 36 channel, 26 fleet manager, 22 price guard, 17 kill switch, 12 types, 10 lockdown, 10 dollar policy, 9 stop card, 4 batch, 3 hidden limits, 3 its next version, 3 RedStone adapter, 1 Chainlink adapter, 1 drip example); `pnpm test` 748 TypeScript tests (213 `@parsec/sdk`, 38 `@parsec/cli`, 26 `@parsec/mcp`, 377 `@parsec/api`, 89 `@parsec/web` component tests in jsdom, 5 for the circuit); `pnpm test:e2e` 26/26 checks and `pnpm verify:live` 25/25 checks (100% PASS) against the Testnet fleet.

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
npx -y https://parsec-treasury.onrender.com/parsec.tgz try          # open a wallet on Testnet, buy over x402, rob it, stop it
npx -y https://parsec-treasury.onrender.com/parsec.tgz try --keep   # the same, and keep the wallet with the settings for your agent
parsec keygen --alg ml-dsa-65
parsec muxed CD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4LCHI 4021
parsec decode WD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4KAAAAAAAAAAPWVMCI
parsec price --asset XLM
parsec discover http://127.0.0.1:8787
parsec pay http://127.0.0.1:8787/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle
parsec fleet status
```

```json
{ "mcpServers": { "parsec": { "command": "npx", "args": ["-y", "https://parsec-treasury.onrender.com/parsec-mcp.tgz"], "env": { "PARSEC_API_URL": "https://parsec-treasury.onrender.com" } } } }
```

`pnpm build` packs the server into that file (`scripts/build-mcp-package.mjs`), so nothing has to be cloned or built. Add `PARSEC_VAULT_ID` and `PARSEC_AGENT_SECRET` and the local server gains three more tools for your own vault: `parsec_wallet` (limits, balance, frozen or not), `parsec_buy` (request, 402, signed payment, answer) and `parsec_hire_helper` (a share of the budget for another agent, with a key of its own). The hosted `/mcp` never offers them, because it would need the key.

The same 11 tools are available remotely at `POST /mcp` (`{"type": "http", "url": "<origin>/mcp"}`). `parsec_execute_agent_spend` is the only tool that can submit a transaction (`readOnlyHint: false`). `pnpm demo:mcp` runs a real MCP client against the built server.

## Appendix: Integrations

- **Remote MCP over HTTP (`POST /mcp`, `GET /mcp`):** stateless Streamable HTTP JSON-RPC 2.0 (`initialize`, `ping`, `tools/list`, `tools/call`; protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`). Errors: `-32700`, `-32600`, `-32601`, `-32602`.
  ```bash
  curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
  ```
- **Agent discovery:** `GET /llms.txt`, `GET /skill.md`, `GET /.well-known/parsec.json` (contracts, MCP catalog, MPP pricing, endpoints), `GET /api/audit-log` and `/api/audit-log.csv` (the 27 numbered proofs, session events and recent RPC events). The MCP catalog, CLI help and well-known document come from one shared catalog in `@parsec/sdk`.
- **Signed webhooks:** blocked spends (`policy.cap_exceeded`, `policy.recipient_not_allowlisted`), red-team blocks and fleet lockdown / restore emit events signed with `X-Parsec-Signature-256: sha256=<HMAC-SHA256>` (`PARSEC_WEBHOOK_SECRET` or a per-process key). Routes: `GET /api/webhooks/events`, `POST /api/webhooks/verify`, `POST /api/webhooks/test`.
- **Live stats and heartbeat:** `pnpm heartbeat` appends SHA-256 fingerprinted read-only guard runs to [`deployments/live-runs.json`](../deployments/live-runs.json) (8 checks per run, including the pinned guardian commitments). `GET /api/stats` (SHA-256 sealed), `POST /api/stats/check`, `GET /api/snapshot`; `/?view=stats` re-derives the hash in the browser. The committed log holds 15 runs against the current fleet at ledgers 6,438,870 to 6,440,553, all 8/8 PASS.
- **Mission Control extras:** CAP-84 Sub-Account Studio (W... encoder, decoder, QR, 70/20/10 preview), Plain / Technical modes (`?mode=plain|technical`), Fleet Exposure & Rent Savings Calculator, in-browser ML-DSA benchmark and Policy Builder (ML-DSA loaded on demand).
- **Telegram bot and Mini App (optional):** `POST /api/telegram/webhook` is a read-only bot (`/start`, `/help`, `/fleet`, `/check <amount>`, `/stats`, `/proofs`, inline buttons) and the Mini App is the SPA at `/?tg=1` with a self-hosted bridge (no CDN script). `PARSEC_TELEGRAM_BOT_TOKEN` and `PARSEC_TELEGRAM_WEBHOOK_SECRET` are optional; without a token the webhook runs as a dry run that returns the reply in JSON. Telegram does not promise to save a file a page has made, so inside Telegram the owner key is also given, and taken back, as text. `GET /api/telegram/status` reports the configuration as booleans.
- **Security headers:** the SPA sends `default-src 'self'; script-src 'self'; ...; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`; the offline recovery signer (`/recovery`, `/api/recovery-html`) sends `X-Frame-Options: DENY` and a hash-pinned `default-src 'none'` policy.

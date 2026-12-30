# Engineering Difficulties

Problems I hit while building and running Parsec on Stellar Testnet (protocol 30), what caused them, and what I did. Every number below comes from a live Testnet run recorded in `deployments/testnet.json`, `README.md`, or the script output named in each section.

## 1. Protocol 30 host bug: CAP-85 `ExternalRef` + `CustomAccount` in recording mode

**Symptom.** Simulating any call that Vault Alpha (a CAP-85 `ExternalRef` contract that implements `CustomAccount::__check_auth`) must authorize fails during RPC simulation:

```
HostError: Error(Context, InternalError)
host.0.storage.try_borrow_mut failed
```

The failure happens in recording mode, which is the default `simulateTransaction` path that discovers auth entries. The contract code is not involved: the same call never reaches `__check_auth`. The host message sits in the diagnostic events (`fn_return approve error ... host.0.storage.try_borrow_mut failed`), not in the RPC `error` string, which reads only `HostError: Error(Context, InternalError)`.

**Control experiments (live, `scripts/prove-p30-bug-controls.mjs`, `deployments/p30-bug-controls.json`, ledger 6,438,536).** To isolate the cause I compared four recording-mode simulations on Testnet:

| Run | Contract executable | Who authorizes | Result |
|---|---|---|---|
| Baseline: `XLM_SAC.approve(Vault Alpha, sponsor, ...)` | Vault Alpha, `contractExecutableExternalRef` (owner `parsec-fleet-manager`, tag `parsec-fleet-v1`) | Vault Alpha as a CustomAccount | FAILED, `try_borrow_mut` |
| Control A: `XLM_SAC.approve(control vault, sponsor, ...)` | Standalone `parsec-treasury` `CBWMB4SX...65U3JG`, `contractExecutableWasm`, same treasury WASM `93735102...` | The control vault as a CustomAccount | SUCCESS, 2,565,781 CPU, one recorded `sorobanCredentialsAddressV2` entry for the control vault |
| Control B: `VaultAlpha.deposit_muxed(sponsor, W... #4021, 1 XLM)` | Vault Alpha, `ExternalRef` | The sponsor `G...` account (source-account auth) | SUCCESS, 2,068,282 CPU |
| Control B2: `VaultAlpha.get_state()` | Vault Alpha, `ExternalRef` | Nobody | SUCCESS, 1,131,828 CPU |

The same WASM works as a custom account when it is a normal `Wasm` executable, and the `ExternalRef` vault runs fine in recording mode as long as it is not the address being authorized. The failure therefore needs both: an `ExternalRef` executable and that contract authorizing itself through `__check_auth`. `pnpm verify:live` re-runs Control A live on every run.

**Cause and upstream fix.** [stellar/rs-soroban-env#1783](https://github.com/stellar/rs-soroban-env/pull/1783), merged on 15 December 2026, fixes exactly this line: in recording mode, `emulate_authentication` kept the storage borrow of the reference entry alive while it loaded the Wasm behind it. The public Testnet RPC reports `30.0.1`, built on 11 November, so it still fails there as of 25 December. The checks in this repository accept both results, so an RPC upgrade does not turn them red.

**Workaround.** `scripts/prove-custom-account-auth.mjs` skips recording mode. It builds the `SorobanAuthorizationEntry` for Vault Alpha by hand, signs the sha256 of its preimage with ML-DSA-65 through `authorizeEntry` from `@stellar/stellar-sdk` (which places the result in the entry as the `signatureScVal` that `__check_auth` expects), and then simulates in enforcing mode with that entry attached. Enforcing mode executes `ParsecTreasury::__check_auth` correctly. The CAP-71 delegated proofs (#12, #13) on the fleet vaults use the same approach with a `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES` entry, because recording mode does not support delegation at all.

**Result.** Transaction `d9dde301f9f76ab0cea8e4ef48a5cbf4ca0a786ff692fb2a8a0f6e37712411fa` is `SUCCESS` on Testnet, metered at `4,973,575` CPU instructions. `POST /api/demo/verify-p30-auth` re-checks it live on every call: the recorded tx, the guardian commitment, and that recording mode either fails with the known `try_borrow_mut` error or works. The fresh enforcing simulation runs only where `PARSEC_VAULT_GUARDIAN_SEED_HEX` is configured locally; elsewhere it is reported as `SKIPPED` (the custody guardian is offline by design), not as a failure. It spends 0 XLM and submits nothing.

**Contract errors behind `Error(Auth, InvalidAction)`.** When `__check_auth` rejects a delegated request, the caller only sees `HostError: Error(Auth, InvalidAction)`. The vault's own `TreasuryError` survives in the diagnostic events as an `ScErrorContract` value; `contractErrorCodeFromEvents` in `@parsec/sdk` reads it, which is how the deployment records the live `#7`, `#10` and `#15` rejections of the delegated `SAC.transfer` path. The Rust tests assert the same codes through `authorize_delegated_contexts`.

**A delegate has to be an existing account.** A new `G...` delegate key with a valid guardian-signed policy still got `Error(Auth, InvalidAction)` with no contract code, while over-cap payments were refused with the right `#13`. The host verifies a `G...` signature against the account's signers, and this account did not exist on the network yet. Creating it was the only change needed; it does not need funds. `scripts/register-hosted-keys.mjs` and `scripts/deploy-testnet.mjs` create it first. The vault now also accepts the agent's own signature and verifies that one itself, so an agent that only signs, like the one a visitor connects, needs no account.

## 2. Two-pass simulation is mandatory for ML-DSA auth

**Symptom.** Transactions assembled from a single simulation failed on submit with `INVOKE_HOST_FUNCTION_RESOURCE_LIMIT_EXCEEDED`.

**Cause.** Recording-mode simulation does not run `__check_auth`, because there is no signature yet. The CPU cost of `ml_dsa_65_verify` (about 2.7M instructions on its own) is therefore missing from the resource estimate, and the ledger rejects a transaction that then does far more work than it declared.

**Fix.** `ParsecRpcClient.simulateTwoPass` in `packages/sdk/src/stellar.ts` runs pass 1 to collect the auth entries, signs and attaches them, then runs pass 2 so the simulation meters the real verification cost. The transaction is assembled from pass 2. The live ML-DSA-65 numbers are `4,034,778` CPU for `activate_fleet_lockdown` and `4,973,575` for `__check_auth`, about 4.9 and 6.1 times a roughly 820k Ed25519 baseline and 4% and 5% of the 100M per-transaction budget.

## 3. Post-quantum keys are large, so I store commitments

Raw ML-DSA public keys are 1,312 B (ML-DSA-44), 1,952 B (ML-DSA-65) and 2,592 B (ML-DSA-87). Contract storage rent grows with entry size, so keeping a raw key per vault and per policy would be expensive.

Vaults store a 36-byte `PqKeyCommitment` instead: a `param_set` tag plus the 32-byte `sha256(public_key)`. The caller supplies the full public key with each signed action, and the contract checks its hash against the commitment before it calls `env.crypto().ml_dsa_*_verify`. Storage drops by 97.3% (44), 98.2% (65) and 98.6% (87). Mission Control shows the same table and benchmarks real signing in the browser.

## 4. CAP-84 `MuxedAddress` cannot be a storage key, and reconcile must use the default split

**Storage keys.** The Soroban host rejects `MuxedAddress` as a contract storage key. Every `DataKey` in `parsec-treasury` and `parsec-channel` therefore stores the base `Address` and the `muxed_id: u64` separately, for example `SubAccountTotal(u64, Address)`.

**Reconcile invariant.** A direct SAC transfer to a `W...` address bypasses `deposit_muxed`, so `reconcile_direct_muxed_deposit` sweeps the untracked balance into bucket accounting. An earlier version was permissionless and applied the target sub-account's custom split rule, which could have inflated `AgentHot` or allowed misattribution of untracked balances. Reconcile now requires authorization from the guardian-registered `Reconciler` (`pq_set_reconciler`) and always applies the vault-wide `DefaultSplit` (70/20/10). Custom rules apply only to `deposit_muxed`, where the depositor's `require_auth()` chose the sub-account. The Rust tests `test_reconcile_enforces_default_split_even_with_custom_100_percent_hot_subaccount` and `test_reconcile_requires_guardian_registered_reconciler` cover this.

## 5. Testnet rent for WASM code is expensive, and fees are capped per transaction

**Symptom.** Right after the first deployment, every instance and WASM entry had only its default TTL, about 115,600 to 117,600 ledgers (about 6.7 days), left.

**Cause.** On protocol 30 Testnet, rent for WASM code costs about 0.022 to 0.042 XLM per ledger per WASM. Extending the treasury WASM of that time (25,857 bytes; 33,672 bytes later) to about 31 days was estimated at 17,730 XLM. A transaction fee is a `uint32` in stroops, so one transaction can pay at most about 429 XLM.

**Fix.** `scripts/extend-ttl.mjs` (`pnpm extend:ttl`) probes the full extension, and when the fee would exceed the cap it extends in fee-capped slices of about 388 XLM. It funds itself through Friendbot account merges into the `parsec-dev` sponsor. The first run took 157 `ExtendFootprintTTL` transactions and about 49,500 Testnet XLM for the 6 instances and 5 WASM codes.

**Persistent data has its own TTL.** Extending instances and code does not extend persistent entries. The Vault Alpha buckets, its sub-account total, its agent policy, channel #1 and the fleet vault registry still had about 117,000 ledgers left. The script now also probes these keys, reports keys that were never written (the Beta and Gamma vaults held no balances at first; they now hold live 5 XLM deposits), and extends the 10 live data entries. That run took 10 transactions and about 312 XLM of rent. All 21 tracked entries then had about 539,500 ledgers (31.2 days) left. The script ends by topping the sponsor up to at least 5,000 XLM, so the hosted demo keeps a budget for settlements. Per-transaction replay markers (`ReconciledTx`) are not tracked: they are unbounded and only matter while a duplicate reconcile could still be submitted.

**Second run.** After the next redeploy, `pnpm extend:ttl` extended all 46 tracked entries (6 instances, 5 WASM codes, 35 live data entries, now including the Beta and Gamma buckets and the separate CAP-71 agent entries) to at least 1,050,953 ledgers ahead (about 60 days) in 43 transactions for 42.19 XLM of rent. Only the two new WASM codes (treasury and channel) needed a large extension; the unchanged price guard, lockdown and fleet manager codes had been extended earlier. With 101 vaults one entry per transaction became slow, so up to 40 entries now share one: 349 entries took 18 transactions and 77.7 XLM.

## 6. A public demo drains its own agent bucket

**Symptom.** On the shared hosted demo, every visitor's live `agent_spend` takes from the same 10% `AgentHot` bucket of Vault Alpha. After enough visitors the next spend fails with `#15 InsufficientBucketBalance`, which looks like a bug to the next visitor even though it is the firewall working.

**Fix.** Before a live `POST /api/demo/agent-spend`, the API reads Vault Alpha's live `AgentHot`. If it is below 1 XLM (or the guard's only objection is `#15`) and the sponsor key is configured, it submits a normal sponsor `deposit_muxed` of 10 XLM to `W... #4021` first (+1 XLM `AgentHot`, +7 `ColdPq`, +2 reserve), re-simulates, and reports the refill as `topUp`. Any other block (caps, allowlist, cooldown `#11`, lockdown `#100`) is returned untouched and nothing is submitted. The UI explains `#11` as a cooldown and shows a page-wide banner during a lockdown, so another visitor's kill switch does not look like an outage.

## 7. One fee account, two submitters

**Symptom.** When a visitor settled a stream while the agent paid through x402, the x402 payment failed with `settle_exact_stellar_transaction_submission_retryable`.

**Cause.** Both transactions were sent from the same fee account in the same ledger. The network keeps one pending transaction per account and answers the second with `TRY_AGAIN_LATER`. Relay writes already had a queue, the x402 facilitator submitted on its own.

**Fix.** Both now go through one queue (`withFeePayer` in `apps/api/src/relay.ts`). In a Testnet run with an agent purchase, an agent payment and a stream settlement at the same time, all of them settled.

## 8. Fallback models that failed only when needed

**Symptom.** The live agent has three models in order. When the first one was unavailable after a tool call, the run ended without an answer although the other two were up.

**Cause.** An assistant message that calls a tool carries `content: null`. The first model accepts it, the other two answer with a schema error. A test with a single question never reaches that turn, so every model looked healthy on its own.

**Fix.** The gateway replaces `null` with an empty text before it calls a model, and reports which models failed on the way. The API logs that, and a closing sentence that is missing no longer hides the payments the contract already judged.

## 9. Ten visitors at once

**Symptom.** Ten messages sent to the live agent at the same moment: four were answered, six got "busy". Of the answered ones, some purchases ended as "failed" without the vault being asked.

**Cause.** A whole run, language model included, waited behind the previous one, although only the payments share a balance. The failed purchases came from the model: asked to buy one API call, it sometimes called the report tool with an invented address (4 of 15 runs).

**Fix.** Only wallet calls wait for each other now, so eight runs fit where four did, and the page sends a ninth message again by itself. The report tool is offered only when the message contains an account address: 15 of 15 runs then chose the right tool. In the repeated load test all eight visitors got the contract's answer, the last one after 34 seconds.

## 10. A page that worked in every test and died in the browser

**Symptom.** After a change to the SDK the page no longer started: `Buffer is not defined`. All tests were green.

**Cause.** Vitest runs in Node, where `Buffer` is a global. A browser has none. The web app adds it as its first step, but the modules it imports run before that step, and a new one used `Buffer` while it loaded.

**Fix.** The module no longer needs `Buffer` while it loads, and a test now bundles the browser entry and runs it in a context without any Node global. I also run each flow once in a real browser before a release.

## 11. The freeze that overtook a payment

**Symptom.** Eight agents pay without a pause while one signature freezes the fleet. Now and then a payment that was already on its way did not end with the wallet's refusal `#100`, but with an error of the network itself.

**Cause.** A transaction lists what it may read, and the list comes from the simulation. The payment was simulated against the treasury's code. By the time it ran, the shared reference pointed at the lockdown code, which was not on the list, so the call was stopped before any contract could answer.

**Fix.** The payment also lists the lockdown code as something it may read. It costs 0.002 XLM more in the fee limit, and a freeze that arrives in the middle is now answered by the contract.

## 12. An accepted transaction that never arrived

**Symptom.** Extending the storage of the contracts took 77 transactions at that time. One of them was accepted by the RPC node and never appeared in a ledger, which ended the whole job.

**Cause.** "Pending" means that a node took the transaction into its queue. The network may still drop it.

**Fix.** Extending an entry twice does no harm, so the job builds the transaction again, up to three times.

## 13. The agent package that existed only on my machine

**Symptom.** The block under **Connect my agent** worked locally. On the hosted site `npx` stopped with `TAR_BAD_ARCHIVE`.

**Cause.** The container had its own list of build steps, and the new packing step was missing from it. The file did not exist there, and the fallback of the web app answered the request with the start page and a 200.

**Fix.** The container runs the same `pnpm build` as everyone else, a missing package is a 404, and CI now builds the container and unpacks the package it serves.

## 14. Signing orders for contracts that do not exist yet

**Symptom.** Opening a wallet took about 25 seconds: deploy, wait, set the limits, wait, deposit, wait. If one step failed, a half-made wallet stayed behind.

**Cause.** Every step was a transaction of its own and had to wait for the ledger of the one before it.

**Fix.** An order is a signature over a contract address and its nonce. The address follows from the deployer and a salt, and every nonce starts at zero, so the browser can sign every opening order before anything exists. A small batch contract then runs both deployments, the orders and two deposits in one transaction. It takes about 7 seconds, and it is all or nothing.

## 15. A policy that would have made an account weaker

**Symptom.** A kill switch that only looks at its own flag looks harmless. Attached to an OpenZeppelin account with two signers, it would let one of them pay alone.

**Cause.** In `stellar-accounts` a rule without policies needs all of its signers. As soon as a rule has a policy, only the policies decide.

**Fix.** The switch asks for every signer itself. At first it did so only when it was the single policy of a rule and left the question to the others next to it. Then the stop card became a policy too, written the same way, and with both on one rule each waited for the other: a payment without any signature passed. A test found it before anybody used the two together. Now each of them always asks for every signer. The tests run both inside the library's own account code.

## 16. An address the model could not copy

**Symptom.** The owner approved one customer number of an account, an `M...` address, and the agent said the address was invalid.

**Cause.** An `M...` address contains a long run of the letter A. The model gave it back two letters short, three times out of three. Once that was fixed, the x402 package refused the payment as well: it looks for the `M...` address in the transfer event, and the ledger writes the plain address there and the customer number next to it.

**Fix.** The last characters of an address are a checksum. When it does not fit, the API takes the address from the visitor's own message that has the same beginning and the same checksum. Direct transfers to a customer number no longer go through the x402 check, which exists for purchases.

## 17. The right number from the wrong contract

**Symptom.** Two wallets share a $0.03 cap. The second one was refused, as it should be, but the page gave the reason "address not on the list" (`#10`) instead of "shared cap used up" (`#30`).

**Cause.** Contracts number their errors independently. The wallet asks the switch first, the switch answers with its own `#10`, and the wallet then refuses with `#30`. The host writes the switch's answer into an event in the wallet's name ("contract try_call failed"), and my reader took the first number it saw there.

**Fix.** The reader skips events that only report an answer and takes the last error the wallet raised itself. The test uses the events of the real transaction. The same reader now explains a payment that is stopped between its check and its settlement, which used to show an internal code of the payment service.

## 18. The fleet vault that could pay after all

**Symptom.** My notes said that a CAP-85 fleet vault cannot pay an x402 seller because of the host bug in section 1. So the live agent had a vault with its own code, outside the fleet it was meant to show.

**Cause.** The bug is in the recording simulation, and that is a step of one client. The seller and its payment service never see it. They get a signed entry and simulate with it.

**Fix.** The SDK already writes and signs the entry without a recording run. I pointed it at a fleet vault, and the public service of x402.org settled the payment. The live agent now pays from a fleet vault, and one signature stops it together with the other hundred.

## 19. An alarm needs keys that nobody has

**Symptom.** The stop card can stop agents, but somebody has to notice that something is wrong. If Ed25519 breaks, the first person to know is the thief.

**Cause.** A quantum computer leaves no trace on a ledger. A forged signature looks like a real one.

**Fix.** The contract names two public keys made from the hash of a sentence. Nobody has their private keys, so a signature under one of them is the trace. Whoever makes one gets the reward and stops everything that asks the contract. To try it without breaking Ed25519, the same code runs a second time with keys that everybody can have, and that drill ends by itself after about two minutes.

## 20. A proof that cost twice as much as it had to

**Symptom.** The first version of the hidden limits had a proving file of double the size, which a phone would have had to load before its first payment.

**Cause.** The circuit hashed four values at once. The Poseidon implementation I use grows steeply from four inputs on.

**Fix.** The same values go through hashes of at most three inputs. The contract does the same with the host's own Poseidon function, and a test compares both sides.

## 21. The node was slow, and I asked it for too much

**Symptom.** On one evening every page took five seconds longer than usual, and a guard check of one second took 26.

**Cause.** The public RPC node of Testnet needed 4 to 9 seconds for every question, a health check included. Only simulations still came back in 0.2 seconds. On top of that I read the number of the newest ledger with `getLatestLedger`, whose answer now carries the whole ledger, up to 776 KB.

**Fix.** The number comes from `getHealth`, 205 bytes. Reads go to a second public node too when the first has not answered after 0.7 seconds, and answers from before the newest ledger already seen are not used. A transaction that one node refuses while the other one stays silent counts as sent, because it may still reach the ledger and a new one could pay twice. Tests with two local nodes: `packages/sdk/test/rpc-retry.test.ts`.

## 22. Wallets with seven days to live

**Symptom.** A check of the ledger showed that five contracts which the check page reads, and the wallet with the public key, had seven days left.

**Cause.** Testnet archives an entry that nobody extends, and the contracts extend themselves only when they are used on their last day. I first wrote here that an archived wallet would look as if it had never existed. Then I tried it on contracts of other people that had run out. Both public nodes still return them, with 0 as their last ledger, and the next call brings them back by itself. What stays is the cost: that call also pays to restore what it touches.

**Fix.** The lifetime script now covers every contract that the check page reads, and a test compares the two lists. For wallets that visitors open, the API takes the footprint of each transaction it sent and extends what ends within 30 days to 60. A separate account pays for that, a few seconds later, so no visitor waits and no later call pays for a restore.

## 23. Four visitors, one after another

**Symptom.** Four browsers opened the page about existing accounts at the same moment. Each step took about 20 seconds, where one visitor alone waits five. Nothing failed, so no log showed it.

**Cause.** Stellar takes one transaction per account and ledger, and one account paid for everybody. The agent on the first screen had a second queue: the next visitor waited until the refused payment of the one before was on the ledger.

**Fix.** Eight accounts carry the transactions, and a visitor gets the next free one. A refusal moves no money, so it leaves the queue as soon as the contract has said no. Where a call needs the fee payer to agree, it signs an authorization for that call alone. My check of that authorization knew only the older of two formats, and the Testnet node answers in the newer one. The first test that sent such a call from another account failed on exactly that. Four visitors now finish the whole page in 50 seconds instead of 167.

## 24. The payment that owed rent it had not been told about

**Symptom.** One of three agents reported that its first purchase "was not sent". [The same purchase](https://stellar.expert/explorer/testnet/tx/68354a857be07babe91c4699b858e9bb31db25123759c439a65f76e1723927b1) went through one ledger later.

**Cause.** The [failed transaction](https://stellar.expert/explorer/testnet/tx/6e69f98562d1ef3cf483f398888879a5dd5f20df5e2bc5c4303a135426639d46) says `insufficient_refundable_fee`: a rent of 53,757 stroops was due and 17,941 were there. A ledger entry that many wallets share, such as the balance of a shop, is renewed by the first payment after it reaches a certain age. Here that moment fell between the simulation and the ledger, five seconds later, so the simulation had not counted it.

**Fix.** Every simulated fee now gets a reserve of 300,000 stroops (0.03 XLM). I measured what a week more costs for the entries that payments share, and the most was 153,767. The reserve costs nothing: the network returns what is not used in the same transaction.

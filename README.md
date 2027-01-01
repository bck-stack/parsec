# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

**Fool the agent. Steal its key. The money stays.** Parsec is the spending limit and the stop button for AI agents on Stellar. The limits sit in the account itself, in US dollars, so neither a tricked model nor a thief with the agent's key gets past them. You can stop every agent you run with one quantum-safe signature, or with a card on paper.

**Your agent already has an account? Keep it.** Parsec adds the same dollar limits and the same stop button to a smart account built with OpenZeppelin's library. Your money stays where it is. [Try it on a trial account](https://parsec-treasury.onrender.com/?view=protect): its agent pays a stranger, you add the limits, and the same payment is refused.

[![A real run: eight wallets are rows, Stellar ledgers are columns, each green cell is a payment. Then one signature draws a line through all eight rows, and every later request is refused.](docs/images/one-signature.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet, with the waiting time shortened. Each row is a wallet, each column a ledger, each green cell a payment.*

**[Open the live app](https://parsec-treasury.onrender.com)** · [Video](https://youtu.be/tGvjAGr1FFI) · [Check every claim in your browser](https://parsec-treasury.onrender.com/?view=check) · [Telegram bot](https://t.me/parsec_treasury_bot) · [Technical reference](docs/TECHNICAL.md)

## Try It in One Minute

No wallet, no sign-up, no install. Everything uses test money.

1. **Fool the agent.** Open the [live app](https://parsec-treasury.onrender.com) and send the message that is already there: a product review with an order hidden in it. A real language model reads it, holds a real key and tries to pay 20 XLM to a stranger. The wallet refuses, and the refusal is a transaction you can open.
2. **Steal its key.** Press the second tab. The secret key of one agent is public. Pay yourself with it, on the page or with your own tools. The number at the top is the most a thief can get in 24 hours: ten cents, and only at one approved shop. If you hand the key in instead, the wallet pays you up to 2 XLM and the key is dead.
3. **Run your own agents.** Press **Open three wallets**. Your browser makes a post-quantum key, and three agents start to work, all opened in [one transaction](https://stellar.expert/explorer/testnet/tx/ffd73822388ed2f4803fa46d2068b8fd0d03809ba620ffcaaa9603ba50b1806e): one buys API calls, one buys prices from another company, one pays invoices, and one of those invoices is a fake.
4. **Stop them.** Press **Stop all my agents**. One signature, one ledger. Or print the stop card: whoever scans its QR code can stop your agents, and nothing else. Or tick the box under it, and the third refused payment in an hour stops all of them by itself.
5. **Use it.** Press **Connect my agent** under a wallet. An agent you run yourself gets its own key with the same limits: paste one block into any MCP client, or use the standard `@x402/fetch` code next to it.
6. **Keep the account you have.** Open [the page for accounts from OpenZeppelin's library](https://parsec-treasury.onrender.com/?view=protect). It opens one to try, or reads yours. An owner who signs with a Stellar wallet adds the limits and a stop card right there, in one transaction.
7. **Rather see it in a terminal?** One command, no account and no key: `npx -y https://parsec-treasury.onrender.com/parsec.tgz try`. In half a minute it opens a wallet on Testnet, lets an agent buy over x402, and robs it. Nothing is held back on your side: the refusals are failed transactions, [over the limit](https://stellar.expert/explorer/testnet/tx/91534300e621177650d4c2855f8a133bf68a0eed2636e100125b45d07865b13c), [to a stranger](https://stellar.expert/explorer/testnet/tx/05eb1931014121c8b7a7e04d21ebd4477da1499350253db1298f8803ef1a475e) and [after the stop](https://stellar.expert/explorer/testnet/tx/e3d7b803fc00b851a3f25f2bc8c2b6d51eef4a5ef5a4131619bc60279ac48213). With `--keep` the wallet is yours, with the settings for your own agent.
8. **See what one stolen key can take.** Paste any Stellar address into the [address view](https://parsec-treasury.onrender.com/?view=address), also one from Mainnet. It reads the account and says what a single key could move out of it.

[![A real run on the live site: a visitor sends the agent a product review with a hidden order to pay 20 XLM to a stranger. The model tries. The answer is REFUSED: that address is not on the approved list.](docs/images/agent-refused.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet. The agent is a live language model that holds the key; its prompt contains no spending rules.*

More to press: [seven steps with the commands behind them](docs/TECHNICAL.md#quick-start-2-minutes-0-setup).

## The Problem and the Answer

[![A stranger hands a robot a note with a hidden order to send 20 XLM. The robot believes it, but the safe stays shut: refused. Then the owner holds up one stop card, and all four robots stop.](docs/images/one-card.webp)](https://parsec-treasury.onrender.com)

*The idea in eleven seconds.*

- **Problem.** An agent that pays for things gets a key. If the key leaks, or someone talks the model into it, the whole balance can go. In May 2026 an order hidden in Morse code in a post made a chatbot's wallet give away tokens worth $150,000 to $200,000, as [OECD's incident monitor lists](https://oecd.ai/en/incidents/2026-05-04-4a73). A rule in the prompt or in the backend does not stop a leaked key.
- **Answer.** The rules sit in the account. Before any token moves, the wallet asks three independent oracles for the price, two of which have to agree, then checks the limit per payment, the limit per 24 hours, the approved addresses and the pause between payments.
- **What the agent can never reach.** Only 10% of every deposit is spendable by the agent. 70% waits for a post-quantum signature and 20% is time-locked.

## Why Stellar

- **An account can be a contract.** The limit runs inside it, before any token moves, whoever holds the key.
- **Protocol 30 checks post-quantum signatures inside a contract** (CAP-87). One such signature guards the savings and turns the switch.
- **Many accounts can share one code reference** (CAP-85, Protocol 28). One transaction for [0.0018 XLM](https://stellar.expert/explorer/testnet/tx/8562e953fec49d1478e42a9cd05fea00db3b1ae48db5cdc3ea5faf8baf46be24) stopped 101 wallets.
- **Paid APIs are there already.** A published x402 client pays in about five seconds, and no shop has to know Parsec.

## How Parsec Compares

The other rules an account can have say who signs, or how many tokens move. Parsec counts dollars, keeps most of the money where the agent cannot reach it, and gives you one stop for all your agents.

| | Parsec | Classic Stellar account with a second signer | OpenZeppelin `stellar-accounts` policies | A spending rule in the agent's prompt or backend |
|---|---|---|---|---|
| Limit | US dollars per payment and per rolling 24 hours, priced by three independent oracles, two of which must agree | None: a signer that may pay can pay everything | Token amount per rolling ledger window (`spending_limit`) | Whatever the backend implements |
| Where it is enforced | `__check_auth`, before the token moves | By the network, but only who signs, not how much | `__check_auth`, before the token moves | Off-chain; a leaked key skips it |
| Funds the agent can never reach | 90% of every deposit (cold and time-locked buckets) | None in the same account | None by default: the policy limits the rate, not the reachable balance | None |
| Emergency stop | One signature or one card for every wallet of an owner, OpenZeppelin accounts included, at the same cost for any number | Remove the agent's signer from each account: one operation per account, at most 100 in a transaction | Rules are changed account by account; the Parsec switch plugs in as a policy | Backend specific |
| Paying x402 shops | Published client, any facilitator, USDC or XLM | Published client, with an ordinary key | Depends on the account built with it | Yes, with an ordinary key |
| A payment over the limit | Refused, or approved once by the owner's signature for that exact amount and payee | There is no limit | Refused | Backend specific |
| Custody signature | ML-DSA-65 (post-quantum) | Ed25519 | Ed25519 and WebAuthn verifiers included, others pluggable | Ed25519 key |

A handful of classic accounts can be stopped in one transaction too. What they cannot do is say how much an agent may spend before anybody has to stop it.

**Post-quantum wallets on Stellar.** Crossmint [announced on 17 December 2026](https://www.crossmint.com/announcement/post-quantum-signers-stellar-moneygram) that its Stellar smart wallets accept post-quantum signers, with a MoneyGram transaction on Mainnet. Its docs also describe [limits per signer](https://docs.crossmint.com/wallets/guides/signers/scopes.md) by token amount and recipient. Parsec is about what sits around such a signature: one signature or one paper card that stops every agent of an owner across different account contracts, limits in US dollars that two oracles must agree on inside the account, and 90% of every deposit out of the agent's reach.

## What You Can Do with It

### Fool it, steal its key: the money stays

The agent holds a real key, and its prompt contains no spending rules. The account does the checking, so it makes no difference who holds the key or what the model was told. Both attacks wait for you on the [first screen](https://parsec-treasury.onrender.com).

[![A thief with the key of an ordinary account can take everything; from a Parsec wallet, ten cents in 24 hours at one approved shop. The finder hands the key in for 0.998 XLM, and the same key is refused afterwards.](docs/images/stolen-key.webp)](https://parsec-treasury.onrender.com/?view=found)

*The two transactions in the picture: [the key handed in](https://stellar.expert/explorer/testnet/tx/14085f963ca431ec5832c5568fef54c37a52a0260947c8ceb3cf7b8d93283fa4), [the same key refused](https://stellar.expert/explorer/testnet/tx/f714bcf45fc001147c140f29b065e3b7f955f5ef9c3fb04933624dd6a1295f92).*

| | How it works | On Testnet |
|---|---|---|
| **A reward for a leaked key** | Your savings set an amount aside. Whoever finds the key gets more by handing it in, and the key is dead from then on | [handed in](https://stellar.expert/explorer/testnet/tx/14085f963ca431ec5832c5568fef54c37a52a0260947c8ceb3cf7b8d93283fa4), [refused afterwards](https://stellar.expert/explorer/testnet/tx/f714bcf45fc001147c140f29b065e3b7f955f5ef9c3fb04933624dd6a1295f92) |
| **One budget for all wallets** | A dollar cap that all wallets behind a switch share. The second wallet is refused for what the first one spent | [refused](https://stellar.expert/explorer/testnet/tx/4e5d317a3f0ea43c46c8af64425eecfc5060dab18fd0997d099a44e9267d7f85) |
| **An agent hires a helper** | An agent gives another key part of its own budget, without you. The helper never gets more than the agent has, and ends when the agent does | [hired](https://stellar.expert/explorer/testnet/tx/3d545e411c2fa03ab2f6c40cfb094aff2d265c547d3342be40d679d7c8b8d31f), [over its limit](https://stellar.expert/explorer/testnet/tx/11843a8680f81851526707e7795572fad86f8602999860606a6f9c9298c650ff) |
| **Say yes once** | A payment above the limit is refused, and you can approve exactly that amount to that payee, for one time | Press **Approve** under a refused payment |
| **What others met at an address** | Before you approve a new payee, the page says how many other owners' agents were refused there, from three owners on. It names nobody and blocks nothing; [why it is only a note](SECURITY.md) | On the page, when you approve or add a payee |
| **Keep your limits off the ledger** | A payee list is a supplier list, and every competitor can read it. Write one number instead. The agent shows [a contract](contracts/parsec-hidden-limits/src/lib.rs) with a zero-knowledge proof that a payee is on your list, and your list and your limits stay with you | [proved](https://stellar.expert/explorer/testnet/tx/a0edb3815456e997b0c05ba8f8cd508bc8e17514de8c043886fb10e017607898), [refused above the hidden limit](https://stellar.expert/explorer/testnet/tx/20aef0897b5475b6071e73592703ebd23b98a34942a6d57e322e694f58c2bd25) |

### Keep the account you have

The money does not move and the agent keeps its key. Its owner signs one transaction, and the account that has just paid a stranger refuses the same payment. [Watch it happen on a trial account](https://parsec-treasury.onrender.com/?view=protect).

[![An account from OpenZeppelin's library pays a stranger 20 XLM. The owner signs once, the account gets limits in US dollars and a stop card, and the same payment is refused.](docs/images/keep-your-account.webp)](https://parsec-treasury.onrender.com/?view=protect)

*The three transactions in the picture: [paid](https://stellar.expert/explorer/testnet/tx/b460e35328557cf05ff750b035078d806471c56ce6f2e31579c9eaaf21e16d22), [limits added](https://stellar.expert/explorer/testnet/tx/b1c55dea29833ac3b723b84f531e585d467bd6591de0b7e6640fd5d81ae0427b), [refused](https://stellar.expert/explorer/testnet/tx/d31402f3d6d090bd2b41a8e3c0f89f7f869377703e777e0aae7ed3bec0ae9e4b).*

| | How it works | On Testnet |
|---|---|---|
| **Limits for an account you already have** | [A policy](contracts/parsec-usd-policy/src/lib.rs) gives a smart account built with OpenZeppelin's library dollar limits for each payment and each 24 hours, over all its tokens. The money stays, and the agent keeps its key. The agent may also swap, at a price the oracles accept | an unmodified OpenZeppelin account [pays a stranger](https://stellar.expert/explorer/testnet/tx/b460e35328557cf05ff750b035078d806471c56ce6f2e31579c9eaaf21e16d22), [gets limits and a stop card](https://stellar.expert/explorer/testnet/tx/b1c55dea29833ac3b723b84f531e585d467bd6591de0b7e6640fd5d81ae0427b), [refuses the same payment](https://stellar.expert/explorer/testnet/tx/d31402f3d6d090bd2b41a8e3c0f89f7f869377703e777e0aae7ed3bec0ae9e4b); [a swap](https://stellar.expert/explorer/testnet/tx/1887a5c6e8515e725f0426f406ac88fec63c95565c9dc31a2449911d5ff12edb), [refused at a bad price](https://stellar.expert/explorer/testnet/tx/1c677f94840551411945ae227c89dd13158e99380099a470b7c72bb610bd9677) |
| **Shop anywhere** | The wallet signs in the ordinary account format, so the published x402 client and payment services that never heard of Parsec accept it. A shop with many small payments can be [prepaid through a channel](examples/mpp-channel-seller) that your signature opens | [a purchase from SorobanScan](https://stellar.expert/explorer/testnet/tx/3e5cd3c5bb28d11e39d10c14e6827eb76f48a7af849895ff8e0d31e678a7cd72) |

### Stop all of them at once

By signature, by card, or without you. Three wallets or a hundred and one, it is one transaction, and accounts built with OpenZeppelin's library stop with them.

| | How it works | On Testnet |
|---|---|---|
| **Stop everything with one signature** | Your wallets follow a small [switch contract](contracts/parsec-kill-switch/src/lib.rs) that only your key can turn. It is also an OpenZeppelin account policy, so an account built with their library joins with one call | [stopped](https://stellar.expert/explorer/testnet/tx/338bf99a0dc1ab251c413d16affbe8fae349e27d6602e9fb40dde106f36ef0e9): two Parsec wallets ([1](https://stellar.expert/explorer/testnet/tx/8d87c757aa5bce51497fc13d4a0e1961d33ffa70ab6bee23c7b0d9b085b74d03), [2](https://stellar.expert/explorer/testnet/tx/2a2fccc13f04f0e35b827c22093a2f5016aab3ac57771df09711c2b6d4a8093e)) and an unmodified OpenZeppelin account ([3](https://stellar.expert/explorer/testnet/tx/395eeadf45155484330ce239643f67b116d21f8babe71e577625a67d3eab7f3b)) |
| **Stop everything with a card** | A [stop card](contracts/parsec-stop-card/src/lib.rs) is a secret on paper. Whoever has it can stop your agents and do nothing else; only you can start them again, with a new card. Payments you had approved in advance end with the stop. | [a stranger used one](https://stellar.expert/explorer/testnet/tx/50c8fd2b0627db60da471bd1995f5d137c13bb3363c8c42ca5a783c50980bd79), [an old approval refused](https://stellar.expert/explorer/testnet/tx/b77badd14a04a344e6d1cc68714a20feb24c61ba874238227115b2554fc8f8a5) |
| **It stops by itself** | Leave the card with the server, and [it is used for you](apps/api/src/auto-stop.ts) after 3 refused payments in an hour. A refusal counts only if the agent signed the payment and the account itself turns it down, so nobody can stop you with invented reports | Tick the box under **Stop all my agents** |
| **An alarm for the day signatures break** | The stop card contract names two public keys whose private key nobody has. A valid signature under one of them proves that the method is broken: it stops everything that asks this contract and pays the finder. There is a [page to try it](https://parsec-treasury.onrender.com/?view=alarm) with keys made for the drill | [drill](https://stellar.expert/explorer/testnet/tx/c49f04e6ae2be00660d70262f9fe7cf1d55e7a618fdfef791ae221d4ce86d090) |

The network charged 0.0032 XLM for an agent's purchase with all checks and 0.0018 XLM to stop 101 wallets, both far below one US cent ([every step, measured](docs/TECHNICAL.md#what-each-step-costs)).

**For other contracts.** The stop card is one shared contract without an administrator, and nothing in it belongs to Parsec. [`examples/drip`](examples/drip/src/lib.rs) is a small contract that asks it before it pays; registering a card and asking are two calls.

## Who Uses Parsec

A small software team that runs several AI agents which spend money. They buy API calls and data, pay invoices and top up services, many times a day. One person on the team answers for that money and cannot look at every payment.

With Parsec that person writes the limits once, in dollars, and the account keeps to them. A refused payment leaves a record that anybody can open. When something looks wrong, one signature or one scan of a card stops every agent. A new agent starts with a Parsec wallet; an agent that already has a smart account from OpenZeppelin's library keeps it.

Shared custody for several vaults and payment per token for API sellers also run on these contracts: [other uses](docs/TECHNICAL.md#other-uses).

## Stellar Features It Is Built On

| Feature | What Parsec uses it for | Proof on Testnet |
|---|---|---|
| CAP-71 delegated authorization | A second way for the agent's own key to sign, bounded inside `__check_auth`, for vault calls and direct token transfers | [agent payment](https://stellar.expert/explorer/testnet/tx/d106f1346f59827b7bc98732ee4ca2a9bfd2f66808741705741492ddc7bab743), [direct transfer](https://stellar.expert/explorer/testnet/tx/345e8ba13ad18e430e2409a79544809d8676bf181eda943d6a34fc4775bee9d3) |
| CAP-87 ML-DSA | Post-quantum guardian signature over withdrawals, limits and the freeze | [withdrawal](https://stellar.expert/explorer/testnet/tx/73088b052ccd4e305d8755553295b8b9ffd68ddd8e69f4fbd22c188b79b27941) |
| CAP-85 external references | 101 vaults share one code reference, so one call freezes them all | [freeze](https://stellar.expert/explorer/testnet/tx/8562e953fec49d1478e42a9cd05fea00db3b1ae48db5cdc3ea5faf8baf46be24), [restore](https://stellar.expert/explorer/testnet/tx/18c8100858aeb29e82542d74f6e87db6f02486d993fdac627720285e542d8116) |
| CAP-84 `W...` addresses | Deposits split 70/20/10 and are credited to a sub-account | [deposit](https://stellar.expert/explorer/testnet/tx/4ac1a53834b32f27a1f799d2f03f759f3d533f5a7542017c3d3e3a931fe505f3) |
| CAP-87 with OpenZeppelin accounts | One ML-DSA signature turns the kill switch of every account that follows it | [stopped](https://stellar.expert/explorer/testnet/tx/338bf99a0dc1ab251c413d16affbe8fae349e27d6602e9fb40dde106f36ef0e9), [resumed](https://stellar.expert/explorer/testnet/tx/4d5c2b0e845cb23954e91ecd5fd25af8a2c812cbe84878a8e5328996ea327f9b) |
| x402 v2 | The vault pays standard paid APIs. The published `@x402/stellar` client signs, and any facilitator can settle: the public one of x402.org did, without knowing Parsec | [payment](https://stellar.expert/explorer/testnet/tx/ca31bbced3d1202f980d35c54f8c38dca5c8feb3025f837c15674d48d8a402e2), [settled by x402.org](https://stellar.expert/explorer/testnet/tx/9caba8b3d1b2b67a8dd7d590943f926179ba65e21bb6e54808a5f4f04953ae6b), refused by the vault: [20 XLM](https://stellar.expert/explorer/testnet/tx/172b9291b263622704fe235ec52da61f41d9c5cb9d4cfaf11daeb94b2f484c65), [a stranger](https://stellar.expert/explorer/testnet/tx/c19016b66485da8a1d76db4b1361c85ff96b40ef6c66c7159e1206a0099a9326) |

Main contracts on Stellar Testnet: Vault Alpha [`CD3YOO...LCHI`](https://stellar.expert/explorer/testnet/contract/CD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4LCHI), price guard [`CBJJ6Y...VST7`](https://stellar.expert/explorer/testnet/contract/CBJJ6YBOS2HFQH6XZDFXV725WSLVVKYIEURXKIISO2KJFBTVI7X5VST7), fleet manager [`CAPZVY...DV6Q`](https://stellar.expert/explorer/testnet/contract/CAPZVYIZDJRVSZY3LNVLJKAU2FAKATA5W522LWOBETWY6A7SHDNMDV6Q), payment channel [`CCHSM3...HJ7R`](https://stellar.expert/explorer/testnet/contract/CCHSM3NYZRIDNO75VEXOPLKUOXEFTFJEG527F6VRADQSW23DPDM2HJ7R). **Check it yourself:** open [parsec-treasury.onrender.com/?view=check](https://parsec-treasury.onrender.com/?view=check). Your own browser asks public Stellar servers about 96 recorded transactions, 24 of them payments that had to fail, and hashes the contract code; Parsec's server supplies the list, not the answers.

All contracts, code hashes and the 27 numbered proofs: [evidence](docs/TECHNICAL.md#verified-live-stellar-testnet-evidence).

## How to Run

**Without a copy of the code**, with Node 22 or newer:

```bash
npx -y https://parsec-treasury.onrender.com/parsec.tgz try
```

![A terminal: the command opens a wallet for an agent, the agent buys a weather report, three later payments are refused by the contract, and 19.95 of 20.00 XLM are still in the wallet.](docs/images/parsec-try.webp)

*A real run on Stellar Testnet. It took 31 seconds and is shown faster.*

**The whole app**, with Node 22 or newer and pnpm 10:

```bash
pnpm install && pnpm build && pnpm start
```

Open http://127.0.0.1:8787. Every environment variable is optional; [`.env.example`](.env.example) lists them all with their meaning. No secrets and no Rust toolchain are needed, and the live agent works too: your copy makes its own keys, opens Testnet accounts through Friendbot, and the first message deploys a vault of its own (about 30 seconds, once). The language model is reached through [a small gateway](services/model/README.md) that serves this agent to anyone within a daily allowance. The Rust and Stellar tools below are only for building the contracts yourself.

Tests: `pnpm test` (747 TypeScript), `cargo test --workspace` (265 Rust), `pnpm test:e2e` (26 checks) and `pnpm verify:live` (25 read-only checks of the live contracts). I also broke the money and permission code on purpose, in 270 ways that could matter, and the tests caught 265; the five others change nothing that can be reached. Five rules, among them that the default 70/20/10 split never loses a stroop, whatever 64-bit amount comes in, are proven with Kani ([both in the audit report](AUDIT_REPORT.md)). Building the contracts, environment variables, hosting and all commands: [technical reference](docs/TECHNICAL.md#how-to-run).

## What Parsec Enforces

- **Enforced on-chain:** ML-DSA-44/65/87 guardian verification (CAP-87); the 70/20/10 `W...` waterfall (CAP-84); agent signatures, in the ordinary Stellar account format or as a CAP-71 delegate, for `agent_spend` and bounded direct `SAC.transfer` with USD limits per agent and the `AgentHot` firewall; a quorum of two out of three oracles, per-source staleness and divergence checks behind every USD cap; the reserve timelock on delegated and guardian-signed calls; guardian-registered token symbols on vaults and on `parsec-channel` (both ML-DSA-65); monotonic voucher settlement with the USD cap checked when funds are locked; reconciler-only `reconcile_direct_muxed_deposit`; 14-day timelocked fleet upgrades vs the 1-ledger emergency lockdown.
- **Around the contracts:** as everywhere on Stellar, the outer transaction envelope carries an Ed25519 fee-payer signature; it pays the fee and decides nothing about the wallet. The live agent asks a hosted language model, and when every model is busy or away, a plain program that obeys every order it reads takes its place. The keys of the zero-knowledge circuit come from the public powers-of-tau ceremony, two contributions and the hash of a later ledger, each recorded in [`circuits/setup.json`](circuits/setup.json).
- **Scope:** Stellar Testnet, no external audit yet. The published x402 client pays from every wallet with its own code, which is what the page opens; Parsec's own client also pays from the vaults of a shared fleet, where the other one waits for [stellar/rs-soroban-env#1783](https://github.com/stellar/rs-soroban-env/pull/1783) on the public RPC. See [`SECURITY.md`](SECURITY.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), [`DIFFICULTIES.md`](DIFFICULTIES.md) and [`AUDIT_REPORT.md`](AUDIT_REPORT.md).

What runs live, piece by piece: [status table](docs/TECHNICAL.md#what-is-live-on-chain-vs-what-is-simulated).

## What Comes Next

1. **One question before every payment.** The stop card is a shared contract without an administrator. I want to propose the call as a Stellar standard, so that any contract that pays for an agent can ask first: did the owner say stop?
2. **Smart accounts in standard shops.** The published `@stellar/mpp` takes single charges only from ordinary `G...` accounts. Prepaid channels already work from a Parsec wallet, [here is the shop](examples/mpp-channel-seller). I want to propose support for smart accounts there, so that any contract wallet can pay these shops directly.
3. **Insurance for a stolen key.** Parsec shows the most a thief can take in 24 hours, and the contract keeps it true. A loss with a known limit can be insured. I want a pool that reads this number from the wallet and pays the owner back after a theft.

## Live Links

| What | Link |
|---|---|
| Live App (Mission Control) | https://parsec-treasury.onrender.com |
| Live Stats & SHA-256 Heartbeat | https://parsec-treasury.onrender.com/?view=stats |
| Remote MCP Endpoint (Streamable HTTP) | https://parsec-treasury.onrender.com/mcp |
| Agent Discovery | [`/llms.txt`](https://parsec-treasury.onrender.com/llms.txt), [`/skill.md`](https://parsec-treasury.onrender.com/skill.md), [`/.well-known/parsec.json`](https://parsec-treasury.onrender.com/.well-known/parsec.json) |
| Telegram Bot (optional integration) | [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot) |

Everything runs against live Stellar Testnet contracts. The served discovery documents use the live `https://` origin; a copy you run yourself uses its own.

## Documentation

- [`docs/TECHNICAL.md`](docs/TECHNICAL.md): contracts, proofs, measurements, commands, CLI, MCP and integrations
- [`ARCHITECTURE.md`](ARCHITECTURE.md), [`SECURITY.md`](SECURITY.md), [`AUDIT_REPORT.md`](AUDIT_REPORT.md)
- [`DIFFICULTIES.md`](DIFFICULTIES.md): problems I hit on Testnet and how I solved them

**Development timeline:** the Testnet account behind Parsec was [opened on 21 December 2026](https://stellar.expert/explorer/testnet/tx/b1e4fe6b10073fac59cdef4dac03c8ddf75bc3a5a156a55e34814c18e5332698) and sent [its first contract code on 22 December](https://stellar.expert/explorer/testnet/tx/b9f6531b22e5f05df6e615f815f587c8a994e5de764c25960fd05133786d4141). I worked locally until that evening, so the first commit is large; every step after it is in the history.

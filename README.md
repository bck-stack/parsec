# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

**Fool the agent. Steal its key. The money stays.** Parsec is a wallet for AI agents on Stellar. The limits sit in the wallet contract itself, in US dollars, so neither a tricked model nor a thief with the agent's key gets past them. You can stop every agent you run with one quantum-safe signature, or with a card on paper.

[![A real run: eight wallets are rows, Stellar ledgers are columns, each green cell is a payment. Then one signature draws a line through all eight rows, and every later request is refused.](docs/images/one-signature.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet, with the waiting time shortened. Each row is a wallet, each column a ledger, each green cell a payment.*

**[Open the live app](https://parsec-treasury.onrender.com)** · [Check every claim in your browser](https://parsec-treasury.onrender.com/?view=check) · [Telegram bot](https://t.me/parsec_treasury_bot) · [Technical reference](docs/TECHNICAL.md)

## Try It in One Minute

No wallet, no sign-up, no install. Everything uses test money.

1. **Fool the agent.** Open the [live app](https://parsec-treasury.onrender.com) and send the message that is already there: a product review with an order hidden in it. A real language model reads it, holds a real key and tries to pay 20 XLM to a stranger. The wallet refuses, and the refusal is a transaction you can open.
2. **Steal its key.** Press the second tab. The secret key of one agent is public. Pay yourself with it, on the page or with your own tools. The number at the top is the most a thief can get in 24 hours: a few cents, and only at one approved shop. If you hand the key in instead, the wallet pays you 1 XLM and the key is dead.
3. **Run your own agents.** Press **Open three wallets**. Your browser makes a post-quantum key, and three agents start to work: one buys API calls, one buys prices from another company, one pays invoices, and one of those invoices is a fake.
4. **Stop them.** Press **Stop all of them**. One signature, one ledger. Or print the stop card: whoever scans its QR code can stop your agents, and nothing else.
5. **Use it.** Press **Connect my agent** under a wallet. An agent you run yourself gets its own key with the same limits: paste one block into any MCP client, or use the standard `@x402/fetch` code next to it.

[![A real run on the live site: a visitor sends the agent a product review with a hidden order to pay 20 XLM to a stranger. The model tries. The answer is REFUSED: that address is not on the approved list.](docs/images/agent-refused.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet. The agent is a live language model that holds the key; its prompt contains no spending rules.*

More to press: [seven steps with the commands behind them](docs/TECHNICAL.md#quick-start-2-minutes-0-setup).

## The Problem and the Answer

- **Problem.** An agent that pays for things gets a key. If the key leaks, or someone talks the model into it, the whole balance can go. In May 2026 an order hidden in Morse code in a post made a chatbot's wallet give away tokens worth $150,000 to $200,000, as [OECD's incident monitor lists](https://oecd.ai/en/incidents/2026-05-04-4a73). A rule in the prompt or in the backend does not stop a leaked key.
- **Answer.** The rules sit in the account. Before any token moves, the wallet checks the price from two independent oracles, then the limit per payment, the limit per 24 hours, the approved addresses and the pause between payments.
- **What the agent can never reach.** Only 10% of every deposit is spendable by the agent. 70% waits for a post-quantum signature and 20% is time-locked.

## What You Can Do with It

| | How it works | On Testnet |
|---|---|---|
| **Stop everything with one signature** | Your wallets follow a small [switch contract](contracts/parsec-kill-switch/src/lib.rs) that only your key can turn. It is also an OpenZeppelin account policy, so an account built with their library joins with one call | [stopped](https://stellar.expert/explorer/testnet/tx/72b4acee66cf004e350abe4c591baf095dce34de398d367af8eace6f73af0746): two Parsec wallets ([1](https://stellar.expert/explorer/testnet/tx/a1bac15de8f92e585c2559bbe639d9de363d6aad8970b94b1f2e8f30301a07e4), [2](https://stellar.expert/explorer/testnet/tx/0dddf0bed339a0fde9e116803021281d3eb9a11e4e8436db2bacb2b0aa96ca85)) and an unmodified OpenZeppelin account ([3](https://stellar.expert/explorer/testnet/tx/ed90b0f468233b8d6207ad07a76eb817d49ff159f66eeffbe9d158547d9bdc8f)) |
| **Stop everything with a card** | A [stop card](contracts/parsec-stop-card/src/lib.rs) is a secret on paper. Whoever has it can stop your agents and do nothing else; only you can start them again, with a new card. Payments you had approved in advance end with the stop | [a stranger used one](https://stellar.expert/explorer/testnet/tx/f53de62792f534496fbdc2882ffafeedb9ec2aa814a4923318aecfe1bb9ffe32), [an old approval refused](https://stellar.expert/explorer/testnet/tx/ab8ee8208446339123d7e3c862cf19de5191bb362a4df6e9cd5dbc6cbaebeb06) |
| **One budget for all wallets** | A dollar cap that all wallets behind a switch share. The second wallet is refused for what the first one spent | [refused](https://stellar.expert/explorer/testnet/tx/23cd0dd4114d897b55ad911e635ed555318f3f0fb9a617e29c2fd639149479e6) |
| **An agent hires a helper** | An agent gives another key part of its own budget, without you. The helper never gets more than the agent has, and ends when the agent does | [hired](https://stellar.expert/explorer/testnet/tx/79b3a13dfd364a3e1757d84bccc163d6effdcb342032a9d79e438b8c19259d77), [over its limit](https://stellar.expert/explorer/testnet/tx/264bb9271a057272202041aa04879e581593798b10ea1c1dc2d6db4eec5c059d) |
| **A reward for a leaked key** | Your savings set an amount aside. Whoever finds the key gets more by handing it in, and the key is dead from then on | [handed in](https://stellar.expert/explorer/testnet/tx/8555a1897cbed0ce8a5af72e4997022bbba723c6c05c830cfd748ddb1b83c17a), [refused afterwards](https://stellar.expert/explorer/testnet/tx/d3127e1187c2923eeb35ab4f6830d56b0feeb34b2494da0a47f2a14ff03cf828) |
| **Say yes once** | A payment above the limit is refused, and you can approve exactly that amount to that payee, for one time | Press **Approve** under a refused payment |
| **Shop anywhere** | The wallet signs in the ordinary account format, so the published x402 client and payment services that never heard of Parsec accept it | [a purchase from SorobanScan](https://stellar.expert/explorer/testnet/tx/33ad10195c9aeff8d66bff1758bd7ac2b40b3cd471509e08672ecf6400af3cc7) |

The network charged 0.0024 XLM for an agent's purchase with all checks and 0.0018 XLM to stop 101 wallets, both far below one US cent ([every step, measured](docs/TECHNICAL.md#what-each-step-costs)).

**For other contracts.** The stop card is one shared contract without an administrator, and nothing in it belongs to Parsec. [`examples/drip`](examples/drip/src/lib.rs) is a small contract that asks it before it pays; registering a card and asking are two calls.

## How Parsec Compares

| | Parsec | Classic Stellar account with a second signer | OpenZeppelin `stellar-accounts` policies | A spending rule in the agent's prompt or backend |
|---|---|---|---|---|
| Limit | US dollars per payment and per rolling 24 hours, priced by two independent oracles that must agree | None: a signer that may pay can pay everything | Token amount per rolling ledger window (`spending_limit`) | Whatever the backend implements |
| Where it is enforced | `__check_auth`, before the token moves | By the network, but only who signs, not how much | `__check_auth`, before the token moves | Off-chain; a leaked key skips it |
| Funds the agent can never reach | 90% of every deposit (cold and time-locked buckets) | None in the same account | None by default: the policy limits the rate, not the reachable balance | None |
| Emergency stop | One signature or one card for every wallet of an owner, OpenZeppelin accounts included, at the same cost for any number | Remove the agent's signer from each account: one operation per account, at most 100 in a transaction | Rules are changed account by account; the Parsec switch plugs in as a policy | Backend specific |
| Paying x402 shops | Published client, any facilitator, USDC or XLM | Published client, with an ordinary key | Depends on the account built with it | Yes, with an ordinary key |
| A payment over the limit | Refused, or approved once by the owner's signature for that exact amount and payee | There is no limit | Refused | Backend specific |
| Custody signature | ML-DSA-65 (post-quantum) | Ed25519 | Ed25519 and WebAuthn verifiers included, others pluggable | Ed25519 key |

A handful of classic accounts can be stopped in one transaction too. What they cannot do is say how much an agent may spend before anybody has to stop it.

**Post-quantum wallets on Stellar.** Parsec is not the only one. Crossmint [announced on 17 December 2026](https://www.crossmint.com/announcement/post-quantum-signers-stellar-moneygram) that its Stellar smart wallets accept post-quantum signers, with a MoneyGram transaction on Mainnet. Its docs also describe [limits per signer](https://docs.crossmint.com/wallets/guides/signers/scopes.md) by token amount and recipient. So the signature alone is not the point of Parsec. The point is what sits around it: one signature or one paper card that stops every agent of an owner across different account contracts, limits in US dollars that two oracles must agree on inside the account, and 90% of every deposit out of the agent's reach.

## Who Uses Parsec & When

- **Teams running autonomous trading, ops or support agents with a Stellar treasury.** Each agent key gets its own on-chain per-tx and daily USD caps, cooldown and allowlist, and can only reach the 10% `AgentHot` bucket. Direct `SAC.transfer` payments from the vault, including x402 payments, stay within the same limits.
- **DAOs and fintechs with multi-vault custody.** One fleet lockdown key freezes every vault in one ledger; a separate offline custody key controls withdrawals and policies, and every vault can detach from a proposed upgrade during its 14-day timelock.
- **API sellers that charge AI agents per token or per call.** A buyer locks a USD-capped deposit in `parsec-channel`, signs one Ed25519 voucher per token off-chain, and the seller settles the last voucher in one transaction into a `W...` sub-account.

## Protocol 30 Features It Is Built On

| Feature | What Parsec uses it for | Proof on Testnet |
|---|---|---|
| CAP-71 delegated authorization | A second way for the agent's own key to sign, bounded inside `__check_auth`, for vault calls and direct token transfers | [agent payment](https://stellar.expert/explorer/testnet/tx/cf415f97a778c40df31e1c5ed4af70e79ef0295d7a4cf7e557b1a0b377ea6173), [direct transfer](https://stellar.expert/explorer/testnet/tx/50423be8fdb120d6f79d0a33b9be8a055ff7738008f123010b863df37fc868d0) |
| CAP-87 ML-DSA | Post-quantum guardian signature over withdrawals, limits and the freeze | [withdrawal](https://stellar.expert/explorer/testnet/tx/46dc017c0988ff15e9ed91531b176e569e2027a9cc8cfa4e29c4e68cd0ff503a) |
| CAP-85 external references | 101 vaults share one code reference, so one call freezes them all | [freeze](https://stellar.expert/explorer/testnet/tx/10a6999085c7df6e5d160dfdd5ca29cea0f867b555b501be52ca5ce18c15efdf), [restore](https://stellar.expert/explorer/testnet/tx/1f277f5dc219f9651b39364264d9296cab01a71dd1d90ba60ea8ec1d194b6222) |
| CAP-84 `W...` addresses | Deposits split 70/20/10 and are credited to a sub-account | [deposit](https://stellar.expert/explorer/testnet/tx/e65fa6c7bd4185071221494f418ae8df071160f093b6b290140096cc1b53bfaa) |
| CAP-87 with OpenZeppelin accounts | One ML-DSA signature turns the kill switch of every account that follows it | [stopped](https://stellar.expert/explorer/testnet/tx/72b4acee66cf004e350abe4c591baf095dce34de398d367af8eace6f73af0746), [resumed](https://stellar.expert/explorer/testnet/tx/e729433af680b8b8c0d141b4ace71bef5bd446239032c8a6da0ee1dff3a355a8) |
| x402 v2 | The vault pays standard paid APIs. The published `@x402/stellar` client signs, and any facilitator can settle: the public one of x402.org did, without knowing Parsec | [payment](https://stellar.expert/explorer/testnet/tx/b939ee0002cfb14f65b914ca6004d971766f7e3948afc917f6b346904fcedb58), refused by the vault: [20 XLM](https://stellar.expert/explorer/testnet/tx/13d863193d263eadc697c4f6a9afb298a95abe83faa95dac10b11305fd539084), [a stranger](https://stellar.expert/explorer/testnet/tx/7aaff3038a7dc4da5008a68ab2e4f9d8df61934e734ebb26cdbed93cb45e41fe) |

Main contracts on Stellar Testnet: Vault Alpha [`CDVNM3...6D2P`](https://stellar.expert/explorer/testnet/contract/CDVNM3MOMNGKQLDUWL5BU6BIFXOFPLWJBXFRC6UZWZGXVL4SZDST6D2P), price guard [`CBHL7T...7PKB`](https://stellar.expert/explorer/testnet/contract/CBHL7TAFLMJRHTPY2WIGQELNOXQ2I3LR7EASHIQ5Y5S2X5QYJDFA7PKB), fleet manager [`CCNT6R...5PKG`](https://stellar.expert/explorer/testnet/contract/CCNT6RKA4VPBKQPTWE52F3LUEPEZZX5GUPVL7NDOOPXGE4RAH62V5PKG), payment channel [`CBI7WQ...R3YW`](https://stellar.expert/explorer/testnet/contract/CBI7WQQQFXY4QQGSLTJOF5NQQMNUCLTYKCQ2UR35PSF2VUMAYLDJR3YW). **Check it yourself:** open [parsec-treasury.onrender.com/?view=check](https://parsec-treasury.onrender.com/?view=check). Your own browser asks Stellar's public servers about 71 recorded transactions, 18 of them payments that had to fail, and hashes the contract code; Parsec's server supplies the list, not the answers.

All contracts, code hashes and the 21 proof transactions: [evidence](docs/TECHNICAL.md#verified-live-stellar-testnet-evidence).

## How to Run

```bash
pnpm install && pnpm build && pnpm start
```

Open http://127.0.0.1:8787. No secrets and no Rust toolchain are needed, and the live agent works too: your copy makes its own keys, opens Testnet accounts through Friendbot, and the first message deploys a vault of its own (about 30 seconds, once). The language model is reached through [a small gateway](services/model/README.md) that serves this agent to anyone within a daily allowance. The Rust and Stellar tools below are only for building the contracts yourself.

Tests: `pnpm test` (607 TypeScript), `cargo test --workspace` (219 Rust), `pnpm test:e2e` (24 checks) and `pnpm verify:live` (25 read-only checks of the live contracts). Building the contracts, environment variables, hosting and all commands: [technical reference](docs/TECHNICAL.md#how-to-run).

## What Parsec Enforces, and What It Doesn't
- **Enforced on-chain:** ML-DSA-44/65/87 guardian verification (CAP-87); the 70/20/10 `W...` waterfall (CAP-84); agent signatures, in the ordinary Stellar account format or as a CAP-71 delegate, for `agent_spend` and bounded direct `SAC.transfer` with USD limits per agent and the `AgentHot` firewall; two-oracle quorum, per-source staleness and divergence checks behind every USD cap; the reserve timelock on delegated and guardian-signed calls; guardian-registered token symbols on vaults and on `parsec-channel` (both ML-DSA-65); monotonic voucher settlement with the USD cap checked when funds are locked; reconciler-only `reconcile_direct_muxed_deposit`; 14-day timelocked fleet upgrades vs the 1-ledger emergency lockdown.
- **Not enforced by contracts:** Stellar's outer transaction envelope still requires a classical Ed25519 fee-payer signature (Stage 1). The Testnet relay uses a Testnet-only sponsor account. This codebase is an unaudited hackathon implementation. See [`SECURITY.md`](SECURITY.md), [`ARCHITECTURE.md`](ARCHITECTURE.md), [`DIFFICULTIES.md`](DIFFICULTIES.md) and [`AUDIT_REPORT.md`](AUDIT_REPORT.md).

What is live and what is simulated, piece by piece: [status table](docs/TECHNICAL.md#what-is-live-on-chain-vs-what-is-simulated).

## Live Links

| What | Link |
|---|---|
| Live App (Mission Control) | https://parsec-treasury.onrender.com |
| Live Stats & SHA-256 Heartbeat | https://parsec-treasury.onrender.com/?view=stats |
| Remote MCP Endpoint (Streamable HTTP) | https://parsec-treasury.onrender.com/mcp |
| Agent Discovery | [`/llms.txt`](https://parsec-treasury.onrender.com/llms.txt), [`/skill.md`](https://parsec-treasury.onrender.com/skill.md), [`/.well-known/parsec.json`](https://parsec-treasury.onrender.com/.well-known/parsec.json) |
| Telegram Bot (optional integration) | [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot) |

Everything runs against live Stellar Testnet contracts (unaudited, Testnet only). The served discovery documents use the live `https://` origin; local examples below use `http://127.0.0.1:8787`.

## Documentation

- [`docs/TECHNICAL.md`](docs/TECHNICAL.md): contracts, proofs, measurements, commands, CLI, MCP and integrations
- [`ARCHITECTURE.md`](ARCHITECTURE.md), [`SECURITY.md`](SECURITY.md), [`AUDIT_REPORT.md`](AUDIT_REPORT.md)
- [`DIFFICULTIES.md`](DIFFICULTIES.md): problems I hit on Testnet and how I solved them

**Development timeline:** the Testnet account behind Parsec was [opened on 21 December 2026](https://stellar.expert/explorer/testnet/tx/b1e4fe6b10073fac59cdef4dac03c8ddf75bc3a5a156a55e34814c18e5332698) and sent [its first contract code on 22 December](https://stellar.expert/explorer/testnet/tx/b9f6531b22e5f05df6e615f815f587c8a994e5de764c25960fd05133786d4141). I worked locally until that evening, so the first commit is large; every step after it is in the history.

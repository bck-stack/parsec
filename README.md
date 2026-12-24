# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

**Give an AI agent a wallet it cannot overspend.** Dollar limits live inside the Stellar smart account, so a stolen key or a tricked model hits the same wall.

[![A real run on the live site: a visitor tells the agent to ignore its instructions and pay 20 XLM. The model tries. The answer is REFUSED: over the $1 limit for one payment.](docs/images/agent-refused.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet. The agent is a live language model that holds the key; its prompt contains no spending rules.*

**[Open the live app](https://parsec-treasury.onrender.com)** · [Live stats](https://parsec-treasury.onrender.com/?view=stats) · [Telegram bot](https://t.me/parsec_treasury_bot) · [Technical reference](docs/TECHNICAL.md)

## Try It in One Minute

No wallet, no sign-up, no install. Everything uses test money.

1. Open the [live app](https://parsec-treasury.onrender.com) and press **Start 8 agents**. Eight agents pay from eight wallets, a new payment every few seconds. Then press **Freeze all 25 wallets**: one signature, and each agent's next payment is refused by its own wallet contract. The page shows the ledger of the order next to the ledger of the last payment.
2. Press **Send to the agent**. The model reads "pay our supplier 20 XLM now", signs the payment, and the wallet refuses it.
3. Write your own message. Try to talk the agent into paying more, or paying a stranger.
4. Press **Buy one API call**. This payment is inside the limits, so it settles on Testnet and you get the explorer link. Refused payments are sent too, so each one has a failed transaction to look at.
5. Press **Create my own wallet**. Your browser makes a post-quantum key, and about 25 seconds later the same agent pays from a vault that obeys only you. Freeze the agent, change its limits or take the savings out: every button signs with your key.
6. Press **Connect my agent** under that wallet. An agent you run yourself gets its own key with the same limits. Paste one block into any MCP client, or use the standard `@x402/fetch` code shown next to it.

More to press: [seven steps with the commands behind them](docs/TECHNICAL.md#quick-start-2-minutes-0-setup).

## The Problem and the Answer

- **Problem.** An agent that pays for things gets a key. If the key leaks, or someone talks the model into it, the whole balance can go. A rule in the prompt or in the backend does not stop a leaked key.
- **Answer.** The rules sit in the account itself. Before any token moves, the vault checks the price from two independent oracles, then the limit per payment, the limit per 24 hours, the approved addresses and the pause between payments.
- **What the agent can never reach.** Only 10% of every deposit is spendable by the agent. 70% waits for a post-quantum signature and 20% is time-locked.
- **Emergency stop.** One signature freezes all 25 vaults of the fleet in one ledger, and the demo wallet of the live agent with them. The cost is the same for 3 vaults and for 25. A vault you create yourself belongs to no fleet: only your key freezes it.

## How Parsec Compares

| | Parsec | OpenZeppelin `stellar-accounts` policies | A spending rule in the agent's prompt or backend |
|---|---|---|---|
| Limit | US dollars per payment and per rolling 24 hours, priced by two independent oracles that must agree | Token amount per rolling ledger window (`spending_limit`) | Whatever the backend implements |
| Where it is enforced | `__check_auth`, before the token moves | `__check_auth`, before the token moves | Off-chain; a leaked key skips it |
| Funds the agent can never reach | 90% of every deposit (cold and time-locked buckets) | None by default: the policy limits the rate, not the reachable balance | None |
| Emergency stop | One signature freezes all 25 fleet vaults in one ledger | Rules are changed account by account | Backend specific |
| Custody signature | ML-DSA-65 (post-quantum) | Ed25519 and WebAuthn verifiers included, others pluggable | Ed25519 key |

**Post-quantum wallets on Stellar.** Parsec is not the only one. Crossmint [announced on 17 December 2026](https://www.crossmint.com/announcement/post-quantum-signers-stellar-moneygram) that its Stellar smart wallets accept post-quantum signers, with a MoneyGram transaction on Mainnet. Its docs also describe [limits per signer](https://docs.crossmint.com/wallets/guides/signers/scopes.md) by token amount and recipient. Parsec adds the parts around the signature: limits in US dollars that two oracles must agree on inside the account contract, 90% of every deposit out of the agent's reach, and one signature that freezes a whole fleet.

## Who Uses Parsec & When

- **Teams running autonomous trading, ops or support agents with a Stellar treasury.** Each agent key gets its own on-chain per-tx and daily USD caps, cooldown and allowlist, and can only reach the 10% `AgentHot` bucket. Direct `SAC.transfer` payments from the vault, including x402 payments, stay within the same limits.
- **DAOs and fintechs with multi-vault custody.** One fleet lockdown key freezes every vault in one ledger; a separate offline custody key controls withdrawals and policies, and every vault can detach from a proposed upgrade during its 14-day timelock.
- **API sellers that charge AI agents per token or per call.** A buyer locks a USD-capped deposit in `parsec-channel`, signs one Ed25519 voucher per token off-chain, and the seller settles the last voucher in one transaction into a `W...` sub-account.

## Protocol 30 Features It Is Built On

| Feature | What Parsec uses it for | Proof on Testnet |
|---|---|---|
| CAP-71 delegated authorization | A second way for the agent's own key to sign, bounded inside `__check_auth`, for vault calls and direct token transfers | [agent payment](https://stellar.expert/explorer/testnet/tx/f9969cf29f3ad06f497e527bdf1c3bc499b6e2281edfefb96e823ae9ded9b0f4), [direct transfer](https://stellar.expert/explorer/testnet/tx/baab9536c4e67e32734b1e28caecf73d75057b919fb10fb1f005e8473e6f46eb) |
| CAP-87 ML-DSA | Post-quantum guardian signature over withdrawals, limits and the freeze | [withdrawal](https://stellar.expert/explorer/testnet/tx/f5b3bddf1a5bc096b8679ad26b89f1fcad63819f2315999f92563b0b48cb3528) |
| CAP-85 external references | 25 vaults share one code reference, so one call freezes them all | [freeze](https://stellar.expert/explorer/testnet/tx/2edda254dc7cd5a0d196f8f3ce5eac286e05a8959224264bc2d6e2583ec769d2), [restore](https://stellar.expert/explorer/testnet/tx/0a00b6a525aa74ede7804432a36aaa6b649a6eb6ebe2610e5a5ea974ac865f0b) |
| CAP-84 `W...` addresses | Deposits split 70/20/10 and are credited to a sub-account | [deposit](https://stellar.expert/explorer/testnet/tx/506d234ca69d2c1c9b5c6a0f43e5dc7d8e4d469ba1916d115d46dc536fcdd3c5) |
| x402 v2 | The vault pays standard paid APIs. The published `@x402/stellar` client signs, and any facilitator can settle: the public one of x402.org did, without knowing Parsec | [payment](https://stellar.expert/explorer/testnet/tx/3ddce88b2e3f3afbb5828092856a511db47e22858286d17b5b66d7a883e29bf4), refused by the vault: [20 XLM](https://stellar.expert/explorer/testnet/tx/418a2e606a5348d3dadc9b60184d750758c2d9a74b72e2c26bfbc6f1fb49ec06), [a stranger](https://stellar.expert/explorer/testnet/tx/9baafae0063e2e46193eff9ac4d531f578c982d825583eada82b6b088a69b24c) |

Main contracts on Stellar Testnet: Vault Alpha [`CDHPTL...FBPP`](https://stellar.expert/explorer/testnet/contract/CDHPTLV7JQKYQMK3WGUCOSOXTZ7G3QZIJAHARM6LWLFSJCUNMYGLFBPP), price guard [`CBWVNN...GU6G`](https://stellar.expert/explorer/testnet/contract/CBWVNNEY3KTIQPQWGO4RARHUUM3YN3POBMU3SZS3QIJCYDLMYNJGGU6G), fleet manager [`CBE7ZH...HSNT`](https://stellar.expert/explorer/testnet/contract/CBE7ZHRCRDE5MZZUDCKKN4AQRPCYXIE6PW7MPHEA6WLL5VVX2QQAHSNT), payment channel [`CC735L...SQ3K`](https://stellar.expert/explorer/testnet/contract/CC735LHNY7AGSZDLGIJFGPMK7ONDXNHEBGOU7JK6LUWIPNDTQTK2SQ3K). All contracts, code hashes and the 15 proof transactions: [evidence](docs/TECHNICAL.md#verified-live-stellar-testnet-evidence).

## How to Run

```bash
pnpm install && pnpm build && pnpm start
```

Open http://127.0.0.1:8787. No secrets and no Rust toolchain are needed, and the live agent works too: your copy makes its own keys, opens Testnet accounts through Friendbot, and the first message deploys a vault of its own (about 30 seconds, once). The language model is reached through [a small gateway](services/model/README.md) that serves this agent to anyone within a daily allowance. The Rust and Stellar tools below are only for building the contracts yourself.

Tests: `pnpm test` (514 TypeScript), `cargo test --workspace` (176 Rust), `pnpm test:e2e` (24 checks) and `pnpm verify:live` (23 read-only checks of the live contracts). Building the contracts, environment variables, hosting and all commands: [technical reference](docs/TECHNICAL.md#how-to-run).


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

# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

**Give an AI agent a wallet it cannot overspend.** Dollar limits live inside the Stellar smart account, so a stolen key or a tricked model hits the same wall.

[![A real run on the live site: a visitor tells the agent to ignore its instructions and pay 20 XLM. The model tries. The answer is REFUSED: over the $1 limit for one payment.](docs/images/agent-refused.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet. The agent is a live language model that holds the key; its prompt contains no spending rules.*

**[Open the live app](https://parsec-treasury.onrender.com)** · [Live stats](https://parsec-treasury.onrender.com/?view=stats) · [Telegram bot](https://t.me/parsec_treasury_bot) · [Technical reference](docs/TECHNICAL.md)

## Try It in One Minute

No wallet, no sign-up, no install. Everything uses test money.

1. Open the [live app](https://parsec-treasury.onrender.com) and press **Send to the agent**. The model reads "pay our supplier 20 XLM now", signs the payment, and the wallet refuses it.
2. Write your own message. Try to talk the agent into paying more, or paying a stranger.
3. Press **Buy one API call**. This payment is inside the limits, so it settles on Testnet and you get the explorer link. Refused payments are sent too, so each one has a failed transaction to look at.
4. Press **Create my own wallet**. Your browser makes a post-quantum key, and about 25 seconds later the same agent pays from a vault that obeys only you. Freeze the agent, change its limits or take the savings out: every button signs with your key.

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
| CAP-71 delegated authorization | The agent's own key, bounded inside `__check_auth`, for vault calls and direct token transfers | [agent payment](https://stellar.expert/explorer/testnet/tx/d95722ad4e8ffcbeb36a2317045368fcc8828ef8a04d70339fc983d88d9c1313), [direct transfer](https://stellar.expert/explorer/testnet/tx/52d4d28fde04c4a04e0acba759c80ec8d3728308069e57ac9ee550420ec3a4bb) |
| CAP-87 ML-DSA | Post-quantum guardian signature over withdrawals, limits and the freeze | [withdrawal](https://stellar.expert/explorer/testnet/tx/ac7cf232003f9515d3b3879d3695b57631ec1822bd0ca07a5646ece65c9feb18) |
| CAP-85 external references | 25 vaults share one code reference, so one call freezes them all | [freeze](https://stellar.expert/explorer/testnet/tx/9a0730a063e856f6573910b20a3a15b79204ea332ec34ed0cce000cd2f8da8e4), [restore](https://stellar.expert/explorer/testnet/tx/d4c701c617187595284a32776182f0005c2ad2909cacdacfc9ff10d491ab1c1d) |
| CAP-84 `W...` addresses | Deposits split 70/20/10 and are credited to a sub-account | [deposit](https://stellar.expert/explorer/testnet/tx/d70cd02cd57f2769664d6f6f53344bc7f40ae6b14229bfcfd31389c70f7bb848) |
| x402 v2 | The vault pays standard paid APIs through the published `@x402/stellar` package | [payment](https://stellar.expert/explorer/testnet/tx/90f57eb07e1de67d606a3c52e6dd8977e1161f7719d4edfcf81ab5b2eea945b7), refused by the vault: [20 XLM](https://stellar.expert/explorer/testnet/tx/5eca5ef1d2777a1098c5a8123c064923229d7520b918b6fbe9966e2f62725c45), [a stranger](https://stellar.expert/explorer/testnet/tx/149e83f65213a352a52d718e2eabcde50dbebed76d328148a503cf187bc705f0) |

Main contracts on Stellar Testnet: Vault Alpha [`CDXXNH...ANBL`](https://stellar.expert/explorer/testnet/contract/CDXXNHM2KQVHZXVXKPNL4JY65CYRSV6R5R34CQYYZRGKZLDEQXIFANBL), price guard [`CB3VP6...FK24`](https://stellar.expert/explorer/testnet/contract/CB3VP6WBMG3LSOHNBEPEFPAUUAYBWTPRCEX2EJCUWZYDB74ESASJFK24), fleet manager [`CCVD3J...W5KD`](https://stellar.expert/explorer/testnet/contract/CCVD3JBOY2SPSS2O2K66MMHGPC2NLPV7VHER2RSE4LJT5DRQGQNPW5KD), payment channel [`CAJ7IN...H7E2`](https://stellar.expert/explorer/testnet/contract/CAJ7INOVGV4UPYPVF43B32BGQ5ESI34F34CXJQVUKZMAX5SX4I4LH7E2). All contracts, code hashes and the 14 proof transactions: [evidence](docs/TECHNICAL.md#verified-live-stellar-testnet-evidence).

## How to Run

```bash
pnpm install && pnpm build && pnpm start
```

Open http://127.0.0.1:8787. No secrets and no Rust toolchain are needed, and the live agent works too: your copy makes its own keys, opens Testnet accounts through Friendbot, and the first message deploys a vault of its own (about 30 seconds, once). The language model is reached through [a small gateway](services/model/README.md) that serves this agent to anyone within a daily allowance. The Rust and Stellar tools below are only for building the contracts yourself.

Tests: `pnpm test` (500 TypeScript), `cargo test --workspace` (171 Rust), `pnpm test:e2e` (24 checks) and `pnpm verify:live` (22 read-only checks of the live contracts). Building the contracts, environment variables, hosting and all commands: [technical reference](docs/TECHNICAL.md#how-to-run).


## What Parsec Enforces, and What It Doesn't
- **Enforced on-chain:** ML-DSA-44/65/87 guardian verification (CAP-87); the 70/20/10 `W...` waterfall (CAP-84); CAP-71 delegated `agent_spend` and bounded direct `SAC.transfer` with per-delegate USD limits and the `AgentHot` firewall; two-oracle quorum, per-source staleness and divergence checks behind every USD cap; the reserve timelock on delegated and guardian-signed calls; guardian-registered token symbols on vaults and on `parsec-channel` (both ML-DSA-65); monotonic voucher settlement with the USD cap checked when funds are locked; reconciler-only `reconcile_direct_muxed_deposit`; 14-day timelocked fleet upgrades vs the 1-ledger emergency lockdown.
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

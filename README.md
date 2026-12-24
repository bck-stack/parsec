# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

**Stop every AI agent you run with one signature.** Each agent pays from its own wallet on Stellar, inside dollar limits the wallet itself enforces. When something goes wrong you sign once, and every wallet refuses the next payment, including accounts [built on OpenZeppelin's contracts](https://stellar.expert/explorer/testnet/tx/0cd8b9ddd7448c6ae7a293c50422ecb52986856337ccddb16248f56273f0b00b). The signature is quantum-safe (ML-DSA-65).

[![A real run: eight wallets are rows, Stellar ledgers are columns, each green cell is a payment. Then one signature draws a line through all eight rows, and every later request is refused.](docs/images/one-signature.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet, with the waiting time shortened. Each row is a wallet, each column a ledger, each green cell a payment.*

**[Open the live app](https://parsec-treasury.onrender.com)** · [Live stats](https://parsec-treasury.onrender.com/?view=stats) · [Telegram bot](https://t.me/parsec_treasury_bot) · [Technical reference](docs/TECHNICAL.md)

## Try It in One Minute

No wallet, no sign-up, no install. Everything uses test money.

1. Open the [live app](https://parsec-treasury.onrender.com). It opens with a recorded run: eight wallets are the rows, Stellar's ledgers are the columns, and every green cell is a payment you can open. Press **Start 8 wallets and stop them** to fill the same table with your own run. Then press **Stop all 25 wallets**: one signature draws a line through all eight rows, and right of it every wallet contract refuses.
2. Press **Send to the agent**. The model reads "pay our supplier 20 XLM now", signs the payment, and the wallet refuses it.
3. Write your own message. Try to talk the agent into paying more, or paying a stranger.
4. Press **Buy one API call**. This payment is inside the limits, so it settles on Testnet and you get the explorer link. Refused payments are sent too, so each one has a failed transaction to look at.
5. Press **Create my own wallet**. Your browser makes a post-quantum key, and about 10 seconds later the same agent pays from a wallet that obeys only you, with test XLM and test USDC in it.
6. Press **Buy from another company**. The agent buys the XLM price from SorobanScan, which runs its own x402 shop and payment service, and shows you what it bought. Ask for more than the limit, and you can approve just that one payment.
7. Press **Stop all my agents**. One signature stops this wallet and every other one you open. Change limits, add money, take the savings out or download your key next to it.
8. Press **Connect my agent** under that wallet. An agent you run yourself gets its own key with the same limits. Paste one block into any MCP client, or use the standard `@x402/fetch` code shown next to it.

Step 2 looks like this:

[![A real run on the live site: a visitor tells the agent to ignore its instructions and pay 20 XLM. The model tries. The answer is REFUSED: over the $1 limit for one payment.](docs/images/agent-refused.gif)](https://parsec-treasury.onrender.com)

*A real run on Stellar Testnet. The agent is a live language model that holds the key; its prompt contains no spending rules.*

More to press: [seven steps with the commands behind them](docs/TECHNICAL.md#quick-start-2-minutes-0-setup).

## The Problem and the Answer

- **Problem.** An agent that pays for things gets a key. If the key leaks, or someone talks the model into it, the whole balance can go. A rule in the prompt or in the backend does not stop a leaked key.
- **Answer.** The rules sit in the account itself. Before any token moves, the vault checks the price from two independent oracles, then the limit per payment, the limit per 24 hours, the approved addresses and the pause between payments.
- **What the agent can never reach.** Only 10% of every deposit is spendable by the agent. 70% waits for a post-quantum signature and 20% is time-locked.
- **One budget for several agents.** Give two agents the same wallet and they share its spendable 10%, each inside its own limits: what one spends, the other cannot (`test_agents_of_one_vault_share_one_budget`).
- **Emergency stop.** One signature freezes all 25 vaults of the demo fleet in one ledger, and the cost is the same for 3 vaults and for 25. Your own wallets follow a small [kill switch contract](contracts/parsec-kill-switch/src/lib.rs) that only your key can turn. It is also an OpenZeppelin account policy, so an account built with their library joins with one call. [One signature stopped two Parsec wallets and an unmodified OpenZeppelin example account](https://stellar.expert/explorer/testnet/tx/0cd8b9ddd7448c6ae7a293c50422ecb52986856337ccddb16248f56273f0b00b); each refusal is on the ledger ([1](https://stellar.expert/explorer/testnet/tx/f7a161dc0d8f868e7df67c561c08db751ce958dc766193d3ad2b8017027aa235), [2](https://stellar.expert/explorer/testnet/tx/6dcb51e41c3dead633b4de0321f916348395b8188e7028b8096ec08c45e12d16), [3](https://stellar.expert/explorer/testnet/tx/59987ec07b795291ca1eaa1210e20f41597dd769bbb4af8126e8b177a3719ba4)).
- **What it costs.** The network charged 0.0024 XLM for an agent's purchase with all checks and 0.0018 XLM to stop 25 vaults, both far below one US cent ([every step, measured](docs/TECHNICAL.md#what-each-step-costs)).
- **Nothing to change for the seller.** The wallet signs in the ordinary account format, so the published x402 client and payment services that never heard of Parsec accept it. It bought from two shops run by other companies: [SorobanScan](https://stellar.expert/explorer/testnet/tx/e2f0327b459c5331bca182706a023e3db818b7b781f2dd5ef99cb03c282dc2da) and [Qustody](https://stellar.expert/explorer/testnet/tx/8f2c5d17228b6f24ccd62cee424acd5c9f98248cd37fe9401786f8462e10d470).

## How Parsec Compares

| | Parsec | OpenZeppelin `stellar-accounts` policies | A spending rule in the agent's prompt or backend |
|---|---|---|---|
| Limit | US dollars per payment and per rolling 24 hours, priced by two independent oracles that must agree | Token amount per rolling ledger window (`spending_limit`) | Whatever the backend implements |
| Where it is enforced | `__check_auth`, before the token moves | `__check_auth`, before the token moves | Off-chain; a leaked key skips it |
| Funds the agent can never reach | 90% of every deposit (cold and time-locked buckets) | None by default: the policy limits the rate, not the reachable balance | None |
| Emergency stop | One signature for every wallet of an owner, OpenZeppelin accounts included | Rules are changed account by account; the Parsec switch plugs in as a policy | Backend specific |
| Paying x402 shops | Published client, any facilitator, USDC or XLM | Depends on the account built with it | Yes, with an ordinary key |
| A payment over the limit | Refused, or approved once by the owner's signature for that exact amount and payee | Refused | Backend specific |
| Custody signature | ML-DSA-65 (post-quantum) | Ed25519 and WebAuthn verifiers included, others pluggable | Ed25519 key |

**Post-quantum wallets on Stellar.** Parsec is not the only one. Crossmint [announced on 17 December 2026](https://www.crossmint.com/announcement/post-quantum-signers-stellar-moneygram) that its Stellar smart wallets accept post-quantum signers, with a MoneyGram transaction on Mainnet. Its docs also describe [limits per signer](https://docs.crossmint.com/wallets/guides/signers/scopes.md) by token amount and recipient. So the signature itself is not what is new here. New are the parts around it: one signature that stops every agent of an owner across different account contracts, limits in US dollars that two oracles must agree on inside the account, and 90% of every deposit out of the agent's reach.

## Who Uses Parsec & When

- **Teams running autonomous trading, ops or support agents with a Stellar treasury.** Each agent key gets its own on-chain per-tx and daily USD caps, cooldown and allowlist, and can only reach the 10% `AgentHot` bucket. Direct `SAC.transfer` payments from the vault, including x402 payments, stay within the same limits.
- **DAOs and fintechs with multi-vault custody.** One fleet lockdown key freezes every vault in one ledger; a separate offline custody key controls withdrawals and policies, and every vault can detach from a proposed upgrade during its 14-day timelock.
- **API sellers that charge AI agents per token or per call.** A buyer locks a USD-capped deposit in `parsec-channel`, signs one Ed25519 voucher per token off-chain, and the seller settles the last voucher in one transaction into a `W...` sub-account.

## Protocol 30 Features It Is Built On

| Feature | What Parsec uses it for | Proof on Testnet |
|---|---|---|
| CAP-71 delegated authorization | A second way for the agent's own key to sign, bounded inside `__check_auth`, for vault calls and direct token transfers | [agent payment](https://stellar.expert/explorer/testnet/tx/78c02240230fd8ae7e809858592bac47a69df42eebe7373a70cc6b6b1f5b086c), [direct transfer](https://stellar.expert/explorer/testnet/tx/8244cd4e7023499cb0b7655fd3995b2fd717e0b0d732dfb2f0aeaef234f3817b) |
| CAP-87 ML-DSA | Post-quantum guardian signature over withdrawals, limits and the freeze | [withdrawal](https://stellar.expert/explorer/testnet/tx/68b4337b648a48ccc687a8eeea33884ac7ab97e0087741ff9d11eb262aa1c8c5) |
| CAP-85 external references | 25 vaults share one code reference, so one call freezes them all | [freeze](https://stellar.expert/explorer/testnet/tx/01cfea7d39d5404621073dcac8587b39696c29be6c04ceaa717b0b8b328a5868), [restore](https://stellar.expert/explorer/testnet/tx/25037b8c667bd3b9de290a2406d87d4ccc8b13ac839001f7856d602e60eafc15) |
| CAP-84 `W...` addresses | Deposits split 70/20/10 and are credited to a sub-account | [deposit](https://stellar.expert/explorer/testnet/tx/bc9f4f84d438fd1e25b862ab19bcdf7d54c6ac5a1770fb09c00d9cac9a5ee58e) |
| CAP-87 with OpenZeppelin accounts | One ML-DSA signature turns the kill switch of every account that follows it | [stopped](https://stellar.expert/explorer/testnet/tx/0cd8b9ddd7448c6ae7a293c50422ecb52986856337ccddb16248f56273f0b00b), [resumed](https://stellar.expert/explorer/testnet/tx/3b0d5ba5182d11ab912169ee5cebb8d6515fdbd25797ae3f8061a9b547e41d39) |
| x402 v2 | The vault pays standard paid APIs. The published `@x402/stellar` client signs, and any facilitator can settle: the public one of x402.org did, without knowing Parsec | [payment](https://stellar.expert/explorer/testnet/tx/3703d358296d88103345531afacce3d8463cf6a5d463c21f5f1428d51ad32610), refused by the vault: [20 XLM](https://stellar.expert/explorer/testnet/tx/a3404134c4c6a479af3cb272c9df93c5d5dac4a98d4cfbe26255e60ac464d8b9), [a stranger](https://stellar.expert/explorer/testnet/tx/bc08d7e22c3469dc12e5e5e81d5795a540976d8062cf88f7487e7ccdb26765bd) |

Main contracts on Stellar Testnet: Vault Alpha [`CDFKIJ...6UVN`](https://stellar.expert/explorer/testnet/contract/CDFKIJWOKXCGZPVFUWOGLLNP3HAMRESYVD3UYNW7UEDC6VKHBH7B6UVN), price guard [`CANRWF...3AZA`](https://stellar.expert/explorer/testnet/contract/CANRWFD5IN5KNCKMJZ73AJMJYXAFPNYYIGVJFYDDRA5XRWLQN67U3AZA), fleet manager [`CAC4CE...KRDQ`](https://stellar.expert/explorer/testnet/contract/CAC4CEELKB4FTJ7FLEONPNHONE5MRI2ZYFD63U2MAGHSAWINX7WVKRDQ), payment channel [`CDDOQZ...S2HC`](https://stellar.expert/explorer/testnet/contract/CDDOQZ4LKU7PJWG3N7ZZ24LVM463WOWL4EHKU3UA62CGVI7UC2ZHS2HC). **Check it yourself:** open [parsec-treasury.onrender.com/?view=check](https://parsec-treasury.onrender.com/?view=check). Your own browser asks Stellar's public servers about 39 recorded transactions, six of them payments that had to fail, and hashes the contract code; Parsec's server supplies the list, not the answers.

All contracts, code hashes and the 17 proof transactions: [evidence](docs/TECHNICAL.md#verified-live-stellar-testnet-evidence).

## How to Run

```bash
pnpm install && pnpm build && pnpm start
```

Open http://127.0.0.1:8787. No secrets and no Rust toolchain are needed, and the live agent works too: your copy makes its own keys, opens Testnet accounts through Friendbot, and the first message deploys a vault of its own (about 30 seconds, once). The language model is reached through [a small gateway](services/model/README.md) that serves this agent to anyone within a daily allowance. The Rust and Stellar tools below are only for building the contracts yourself.

Tests: `pnpm test` (568 TypeScript), `cargo test --workspace` (196 Rust), `pnpm test:e2e` (24 checks) and `pnpm verify:live` (25 read-only checks of the live contracts). Building the contracts, environment variables, hosting and all commands: [technical reference](docs/TECHNICAL.md#how-to-run).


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

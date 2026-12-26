# Prepaid Shop Seller (`@stellar/mpp` Channel Mode)

This example runs an unmodified `@stellar/mpp@0.7.1` channel server that accepts off-chain micropayments from a `stellar-experimental/one-way-channel` contract funded directly by a Parsec vault.

## Pinned upstream channel contract

- Repository: `https://github.com/stellar-experimental/one-way-channel`
- Commit: `25dea1b303495a7a4184af7605bbb7671ff08da6`
- License: Apache-2.0
- Compiled WASM SHA-256: `b3977450c338d7a09f07c45803cfbc09edcfbd5e6f3afbe196fc62fbaa37a0a6`

## How it works with a Parsec vault

1. The vault owner deploys and funds `one-way-channel` (`address = vault`, `from = vault`, `to = seller`) with one ML-DSA-65 owner signature via `ParsecTreasury::__check_auth`. The vault bucket firewall debits unlocked buckets (`ColdPq` / `AgentHot`) and never touches locked `TaxReserve`.
2. The agent signs off-chain cumulative commitments with the channel's Ed25519 `commitmentKey` using published `@stellar/mpp/channel/client` and `mppx`.
3. A stolen `commitmentKey` can only pay the immutable `to` seller up to the deposited channel balance. The agent cannot call `top_up` (`#7 DelegateNotAuthorized`) or transfer directly to an unlisted channel (`#10 RecipientNotAllowlisted`).
4. When the seller calls `POST /close`, `@stellar/mpp` submits `close(amount, signature)` on Testnet. The committed amount goes to the seller and any remainder automatically returns to `from` (the vault) as untracked balance, which the reconciler sweeps back into the vault's 70/20/10 buckets via `reconcile_direct_muxed_deposit`.
5. Note on stop cards: while a stop card is pressed, agents are blocked on-chain (`#24 FleetLockedDown`) and `@parsec/sdk` refuses to build or sign a new prepaid shop channel. Funds already deposited inside an already-open `one-way-channel` remain claimable by the seller up to signed commitments until `close` or `close_start` + `refund_waiting_period` + `refund`.

## Run locally (Testnet)

```bash
npm install
CHANNEL_ID=C... COMMITMENT_PUBLIC_KEY=G... SELLER_ADDRESS=G... SELLER_SECRET=S... npm start
```

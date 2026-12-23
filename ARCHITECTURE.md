# Parsec Architecture

Parsec is a post-quantum autonomous treasury, CAP-84 `W...` omnibus sub-account clearinghouse, and policy-bound per-token `MPP` streaming rail built natively on Stellar Protocol 30 ("Bell").

```mermaid
flowchart LR
    Agent["AI Agent / MCP / CLI"] -->|"HTTP 402 + Ed25519 Vouchers (0 gas/token)"| API["MPP Streaming API"]
    API -->|"1 Tx Settle"| Channel["parsec-channel"]
    Channel -->|"CAP-84 W... Muxed Transfer"| Treasury["parsec-treasury"]
    Channel -->|"USD Cap Check"| Guard["parsec-price-guard"]
    Guard -->|"SEP-40 Median + Spread"| Reflector["Reflector Oracle"]
    Treasury -->|"70% Cold / 20% Tax / 10% Hot"| Buckets["Partitioned Buckets"]
    Agent -->|"CAP-71 delegate_auth"| Treasury
    Guardian["ML-DSA-65 Guardian (Browser / Offline HTML)"] -->|"CAP-87 + CAP-85 O(1) Swap"| Fleet["parsec-fleet-manager"]
    Fleet -->|"ExternalRef Tag"| Treasury
    Fleet -->|"1-Block Lockdown"| Lockdown["parsec-lockdown-wasm"]
```

## 1. CAP-87 Post-Quantum Custody (`parsec-types`)
- **Rent-Optimized Key Commitments:** Instead of storing raw 1,312-byte (`ML-DSA-44`), 1,952-byte (`ML-DSA-65`), or 2,592-byte (`ML-DSA-87`) public keys in Soroban persistent storage, Parsec stores a 36-byte `PqKeyCommitment { param_set, pk_hash }` where `pk_hash = sha256(public_key)`.
- **Cryptographic Agility:** `pq_rotate_guardian` allows seamless rotation across NIST FIPS 204 parameter sets (e.g., `ML-DSA-65` to `ML-DSA-87`).
- **Domain Separation & Replay Protection:** Every guardian action hashes `b"parsec/v1" || network_id || contract_id_xdr || action_tag || nonce_be || payload_hash` and requires a strictly monotonic `pq_nonce`.
- **Two-Pass Soroban Simulation:** Because Protocol 30's first `simulateTransaction` runs in recording mode without executing `__check_auth`, `@parsec/sdk` attaches the signed auth entry and runs a second enforcing simulation to meter `~2.7M` CPU instructions for `ml_dsa_65_verify`.

## 2. CAP-84 `W...` Omnibus Sub-Accounts & Auto-Waterfall (`parsec-treasury`)
- One deployed `parsec-treasury` contract serves unlimited `W...` customer, invoice, and agent sub-accounts (`C...` + 64-bit `muxed_id`).
- **Storage Rule:** `MuxedAddress` is never used as a Soroban `DataKey`; `muxed_id: u64` and `Address` are stored separately.
- **Zero-Dust Partitioning:** Every `deposit_muxed` or `reconcile_direct_muxed_deposit` partitions tokens into `ColdPq` (70%), `TaxReserve` (20%, time-locked until `tax_unlock_timestamp`), and `AgentHot` (10%, with `hot = amount - cold - reserve`).
- **Split Rule Scope:** Guardian-registered custom `SubAccount` split rules apply only to authenticated `deposit_muxed`. The `reconcile_direct_muxed_deposit` sweep can only be called by the guardian-registered `Reconciler` (`pq_set_reconciler`, tag `set_recon`; the deployer / API relayer on Testnet) and always uses the vault's `DefaultSplit`, so a third party can neither misattribute untracked balance nor inflate `AgentHot`.

## 3. CAP-71 Auth Delegation & SEP-40 Price Guard (`parsec-price-guard`)
- **Dual-Path `__check_auth`:** `Some(PqSignaturePayload)` verifies ML-DSA against the guardian commitment in all states (including lockdown) and may authorize any context. `None` is the delegated CAP-71 path: every auth context must be `Vault.agent_spend` with `agent = vault` (SAC `transfer` / `approve`, `pq_*` calls, contract creation and other contracts fail with `DelegateNotAuthorized`); then the vault must be unlocked and every delegate from `env.custom_account().get_delegated_signers()` must hold a registered, non-revoked, non-expired `AgentPolicy` that allowlists each recipient before `delegate_auth` is called. Each spend context is then priced once through `parsec-price-guard` and charged against every signing delegate's own per-tx cap, daily cap and cooldown (`AgentDailySpend(delegate, day)`, `AgentLastTx(delegate)`), so delegates never share one budget. `agent_spend` additionally applies the vault-level delegated-spend policy (`agent = vault`), so a delegated spend must fit both.
- **Guardian token registry:** `pq_register_token(token, symbol)` binds each SAC to its oracle symbol; `agent_spend` rejects unregistered tokens (#20) and mismatched symbols (#21) before pricing.
- **Fleet registry:** `deploy_fleet_vault` requires a guardian ML-DSA signature (`dep_vault`); vaults are indexed as `FleetVaultAt(i)` with an O(1) `FleetCount`, so lockdown and restore never iterate the fleet.
- **Multi-Oracle Median Guard:** `parsec-price-guard` queries all registered SEP-40 oracles, rejects missing, non-positive, future-skewed (> 60s), or stale feeds, normalizes to `10^7` (`USD_E7`), computes the median, and rejects feeds whose `(max - min) / median` exceeds `max_deviation_bps`.

## 4. CAP-85 Transparent Atomic Fleet Lockdown (`parsec-fleet-manager`, `parsec-lockdown-wasm`)
- **Mitigating Silent Upgrades:** `env.executable_refs().set(...)` emits no event on child contracts. `parsec-fleet-manager` closes this blind spot by requiring ML-DSA authorization, a timelock (`timelock_secs`, 14 days / 1,209,600 s on the Testnet deployment), and explicit `FleetUpgradeProposed` / `FleetUpgradeExecuted` events for normal upgrades.
- **1-Block Q-Day Freeze:** `activate_fleet_lockdown` bypasses the timelock only to switch the shared `ExternalRef` to a pre-registered, immutable `parsec_lockdown_wasm` hash, atomically halting all classical/agent operations across every fleet vault while keeping `pq_withdraw` and `pq_detach_from_fleet` operational.

## 5. Policy-Bound `MPP` Streaming Channels (`parsec-channel`)
- The paying client signs every voucher (browser Tab 1 or `parsec pay` via `POST /api/mpp/stream`); the API verifies each one against the channel's on-chain `commitment_ed25519_pk` before releasing its token ("Client-signed monotonic Ed25519 voucher batch (verified per token before release)"). `POST /api/mpp/inference` accepts a single `Authorization: Stellar-Voucher` voucher and verifies it the same way. The released tokens come from a deterministic text corpus ("Deterministic Metered Token Stream (HTTP 402 Pay-Per-Token Demo)"), not a hosted language model. `close_with_voucher` requires the recipient's authorization.
- Off-chain Ed25519 vouchers bind `parsec:mpp:v1 || network_id || contract_id_xdr || channel_id_be || cumulative_amount_be || seq_be` at zero gas per token.
- The USD cap is enforced against `parsec-price-guard` when the funder locks funds (`open_channel`, `top_up`). On-chain `settle_voucher` / `close_with_voucher` check only the Ed25519 signature, the strictly increasing `seq` and `cumulative_amount <= deposit`, so a stale oracle or an XLM price rise after delivery can never block a recipient from settling a voucher it already holds. The delta goes to `recipient_muxed` (`W...`).
- Unilateral exits never outrun the recipient: `start_close` (funder) or `pq_freeze_channel` (guardian ML-DSA, tag `ch_freeze`) moves the channel to `Closing` with `close_deadline_ledger = now + wait_ledgers` and moves no funds. Throughout the window the recipient can still `settle_voucher` or `close_with_voucher`. Only after the deadline do `refund` (funder) or `pq_reclaim_after_wait` (guardian, tag `ch_reclaim`) return `deposit - settled_amount` to the funder.
- The API relay follows every `settle_voucher` with `reconcile_direct_muxed_deposit(muxed_id, token, delta, settle_tx_hash)` so the settled delta enters the vault's 70/20/10 buckets, and resumes the voucher cursor from the channel's on-chain `last_seq` / `settled_amount` so restarts never reuse a sequence number. Per-token USD metering uses the live Reflector XLM/USD price from `parsec-price-guard`.

## 6. Single-Process Hosting (`apps/api`)
- When `apps/web/dist/index.html` exists, `apps/api` serves the Mission Control UI as static files with SPA fallback for non-`/api/*` routes, so one process (and the root `Dockerfile`) exposes the UI, the JSON API, and the offline recovery download from a single URL.
- `GET /recovery` serves the offline signer inline. It and `/api/recovery-html` send `X-Frame-Options: DENY` and `Content-Security-Policy: default-src 'none'; script-src 'sha256-...'; style-src 'sha256-...'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'` (hashes computed from the built file, `apps/api/src/security-headers.ts`). Every other response sends `default-src 'self'; script-src 'self'; ...; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org` so Telegram can frame the Mini App.

## 7. Telegram Bot & Mini App (`apps/api/src/telegram.ts`, `apps/web/src/telegramWebApp.ts`)
- `POST /api/telegram/webhook` accepts `message` and `callback_query` updates. Commands (`/start`, `/help`, `/fleet`, `/check <amount>`, `/stats`, `/proofs`) and buttons (`cb:fleet`, `cb:check:<amount>`, `cb:stats`, `cb:proofs`, `cb:help`) share one read-only handler set fed by the API's own relay (`getState`, `simulateSpend`, `buildStats`, `verifyP30Auth`). Nothing signs or submits a transaction.
- Replies are escaped Telegram HTML cards with `inline_keyboard` rows. `TelegramBotClient` sends them with `sendMessage` (`parse_mode: "HTML"`, `reply_markup`) and acknowledges presses with `answerCallbackQuery` before the live RPC work; a card over 4,096 characters falls back to plain text instead of being cut mid-tag. Without `PARSEC_TELEGRAM_BOT_TOKEN` the webhook is a dry run that returns the card in JSON.
- The public origin is `PARSEC_PUBLIC_ORIGIN` or `resolveRequestOrigin(req, config)`. Only an `https://` origin gets `web_app` buttons (`url` buttons in group chats); `http://` origins keep the callback buttons only. `GET /api/telegram/status` and the `telegram` block of `/.well-known/parsec.json` publish `menuButtonUrl` (`<origin>/?tg=1`), the deep-link tabs and the callback values.
- The Mini App is the Mission Control SPA at `/?tg=1`. A zero-dependency bridge talks to `window.Telegram.WebApp`, `window.TelegramWebviewProxy.postEvent` or `window.parent.postMessage` (`telegram.org` parent only) and sends `web_app_ready`, `web_app_expand`, `web_app_set_header_color` and `web_app_set_background_color` (`#090C12`). `App.tsx` reads `?tab=mpp|redteam|qday|vault|proofs` (mapped to the `stream`, `redteam`, `qday` and `muxed` tabs and the Proof Ledger) next to `?view=stats`, and `<html data-tg="1">` compacts the header and adds safe-area padding.

## 8. Verification
- 143 Rust tests (`cargo test`), 357 TypeScript tests (`pnpm test`: 121 sdk, 30 cli, 20 mcp, 186 api), 22/22 E2E checks (`pnpm test:e2e`) and 18/18 judge checks (`pnpm verify:judge`), all against the Testnet deployment in `deployments/testnet.json`.

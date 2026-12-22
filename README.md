# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

Post-quantum autonomous treasury, CAP-84 `W...` omnibus sub-account clearinghouse, and policy-bound per-token `MPP` streaming rail built natively on Stellar Protocol 30 ("Bell").

## Live Links

| What | Link |
|---|---|
| Live App (Mission Control) | https://parsec-treasury.onrender.com |
| Live Stats & SHA-256 Heartbeat | https://parsec-treasury.onrender.com/?view=stats |
| Remote MCP Endpoint (Streamable HTTP) | https://parsec-treasury.onrender.com/mcp |
| Live Telegram Bot | [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot) (https://t.me/parsec_treasury_bot) |
| Agent Discovery | [`/llms.txt`](https://parsec-treasury.onrender.com/llms.txt), [`/skill.md`](https://parsec-treasury.onrender.com/skill.md), [`/.well-known/parsec.json`](https://parsec-treasury.onrender.com/.well-known/parsec.json) |

Everything runs against live Stellar Testnet contracts (unaudited, Testnet only). The served discovery documents use the live `https://` origin; local examples below use `http://127.0.0.1:8787`.

## Problem and Solution

AI agents and automated treasuries on public blockchains face four compounding gaps:
1. **Classical signature exposure:** Ed25519 keys are vulnerable to future cryptographically relevant quantum computers, while storing raw 1.3 to 2.6 KB post-quantum public keys on-chain inflates storage rent.
2. **Per-customer contract sprawl:** Deploying one smart-account contract per invoice or AI agent multiplies deployment fees and state bloat.
3. **Unbounded agent & streaming spend:** Off-chain payment channels and delegated keys lack real-time USD caps, recipient allowlists, velocity limits, and oracle manipulation checks.
4. **Silent fleet upgrades and web downtime:** Shared contract bytecode upgrades can occur without explicit child-contract events, and web frontends can go offline during emergencies.

**Parsec** closes all four gaps in one unified Protocol 30 system:
- **CAP-87 (`ML-DSA-44/65/87`) Rent-Optimized Custody:** Stores 36-byte `PqKeyCommitment` (`param_set` + `sha256(public_key)`) instead of raw 1,952-byte keys, verifying FIPS 204 signatures via `env.crypto().ml_dsa_*_verify()` under context `b"parsec/v1"`.
- **CAP-84 (`W...`) Omnibus Sub-Accounts:** One `parsec-treasury` contract serves unlimited `W...` sub-accounts and partitions every deposit into `ColdPq` (70%), time-locked `TaxReserve` (20%), and `AgentHot` (10%).
- **CAP-71 (`delegate_auth`) + SEP-40 Price Guard + `MPP` Streaming:** Streams off-chain Ed25519 vouchers at 0 gas per token, while on-chain settlement and direct agent spends enforce medianized SEP-40 USD caps, allowlists, and velocity limits.
- **CAP-85 (`ExternalRef`) Atomic Fleet Lockdown + Offline Recovery:** Requires ML-DSA authorization + timelock + explicit events for normal upgrades, enables a 1-block O(1) fleet freeze to `parsec-lockdown-wasm`, and ships a zero-CDN `recovery/parsec-recovery.html` offline signer.

```mermaid
flowchart LR
    Client["CLI / MCP / Browser"] -->|"HTTP 402 + Ed25519 Vouchers"| API["MPP Streaming API"]
    API -->|"settle_voucher"| Channel["parsec-channel"]
    Channel -->|"W... Muxed Transfer"| Treasury["parsec-treasury (70/20/10)"]
    Channel -->|"USD Cap Check"| Guard["parsec-price-guard (SEP-40)"]
    Treasury -->|"CAP-71 delegate_auth"| Agent["Bounded Agent"]
    Guardian["ML-DSA-65 Guardian"] -->|"CAP-87 + CAP-85"| Fleet["parsec-fleet-manager"]
    Fleet -->|"ExternalRef"| Treasury
    Fleet -->|"1-Block Freeze"| Lockdown["parsec-lockdown-wasm"]
```

## Verified Live Stellar Testnet Evidence

Deployed and verified live on Stellar Testnet (`Test SDF Network ; September 2015`, `https://soroban-testnet.stellar.org`) by `pnpm deploy:testnet`. The full machine-readable record is in [`deployments/testnet.json`](deployments/testnet.json).

### Deployed Contracts & WASM Hashes
| Component | Contract ID / Sample Address | Optimized WASM Hash |
|---|---|---|
| `parsec-price-guard` (live Reflector SEP-40) | [`CCHHUN76PJ72DYKGFWD4G2F3OSNLBOFPLOB7ASIXWNXFYDAVCS3274DU`](https://stellar.expert/explorer/testnet/contract/CCHHUN76PJ72DYKGFWD4G2F3OSNLBOFPLOB7ASIXWNXFYDAVCS3274DU) | `d687ef5d2f07f24cc57da5f8e7743854138c8b873dc3d3490bdb85a11040f64e` |
| `parsec-fleet-manager` | [`CARRJAM6EWN5HZTVABFVV2ZSYVTZTVCUI4MVUODX6WMHY3GSL5THA7BK`](https://stellar.expert/explorer/testnet/contract/CARRJAM6EWN5HZTVABFVV2ZSYVTZTVCUI4MVUODX6WMHY3GSL5THA7BK) | `a8ef6feff04e34dc442947316652d152ce8c2dac03b771c2151dc0f1d6abccdd` |
| `parsec-channel` | [`CBEVDVJFMJR4DQNSK366N4DQXDYKFZ4I3D4YBAWPMZXG2RHDJZUKVNAC`](https://stellar.expert/explorer/testnet/contract/CBEVDVJFMJR4DQNSK366N4DQXDYKFZ4I3D4YBAWPMZXG2RHDJZUKVNAC) | `613c08d39431770acff71b6f2d9f812eccc108660f28a035a7d97b283c287b7b` |
| `Vault Alpha` (`parsec-treasury`) | [`CAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSM2N`](https://stellar.expert/explorer/testnet/contract/CAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSM2N) | `8c7756f3da5556d46c6908ce6c17ef352de48f88d14b5d39a803c36cbaecc6f4` |
| `Vault Beta` (`parsec-treasury`) | [`CAV3NZUQW2XNVW2X42XD64EU64GZHUGNONK53U5UODPATRAWHQE4WYX4`](https://stellar.expert/explorer/testnet/contract/CAV3NZUQW2XNVW2X42XD64EU64GZHUGNONK53U5UODPATRAWHQE4WYX4) | `8c7756f3da5556d46c6908ce6c17ef352de48f88d14b5d39a803c36cbaecc6f4` |
| `Vault Gamma` (`parsec-treasury`) | [`CDAB4B2KU4LCU5PBKVKVCX472ALZGNM4Y2OG742OCD4HRLUHDB5HLV2H`](https://stellar.expert/explorer/testnet/contract/CDAB4B2KU4LCU5PBKVKVCX472ALZGNM4Y2OG742OCD4HRLUHDB5HLV2H) | `8c7756f3da5556d46c6908ce6c17ef352de48f88d14b5d39a803c36cbaecc6f4` |
| `parsec-lockdown-wasm` | Standby CAP-85 emergency image | `90251a5561a630e20e111715396d5582d2f1702acc25a67e509df3c6c00cada9` |
| Sample `W...` sub-account (`#4021`) | `WAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSAAAAAAAAAAPWVKFG` | - |

### Verified Testnet Proof Transactions
| Proof Flow | Verified Transaction |
|---|---|
| `deposit_muxed` (`W... #4021`, 2 XLM -> 70/20/10 split) | [`b2724e10...be27f07`](https://stellar.expert/explorer/testnet/tx/b2724e109049f31e8990ad3cafcb85ce7840ca72f1e1bc045b674f5a9be27f07) |
| `pq_set_agent_policy` (ML-DSA-65 signed; $1.00/tx, $5.00/day, allowlist = sponsor) | [`4b92d500...6b97a64`](https://stellar.expert/explorer/testnet/tx/4b92d500151c7fe821d3f3d1bae33f6130199a05f0f2ef5f5948608736b97a64) |
| `agent_spend` (0.01 XLM, SEP-40 bounded, CAP-71 policy) | [`296d74aa...6b09918`](https://stellar.expert/explorer/testnet/tx/296d74aad7eacfb61de6f29888786c7a49c81a4796a903104f889ef026b09918) |
| `open_channel` (`#1`, XLM SAC, SEP-40 USD cap) | [`42d6ece4...1529e37`](https://stellar.expert/explorer/testnet/tx/42d6ece49389b7d60a7cfe8063e8b51927e4e2aaaade37121a93539c41529e37) |
| `settle_voucher` (10-token off-chain stream -> 1 on-chain tx) | [`10a6cf0d...1603cc0`](https://stellar.expert/explorer/testnet/tx/10a6cf0dd2b826345bbdff45a525f622b152dac165dfb2172ea80c3011603cc0) |
| `reconcile_direct_muxed_deposit` (settled delta -> DefaultSplit 70/20/10) | [`3724258f...347bedc`](https://stellar.expert/explorer/testnet/tx/3724258f8006452b9ed9bf9c3edb5d436ca91d44f1ab34af179b2b058347bedc) |
| `pq_withdraw` (ML-DSA-65, 0.1 XLM from `ColdPq`, `@parsec/sdk` signer) | [`39e5d9d5...1d9296a`](https://stellar.expert/explorer/testnet/tx/39e5d9d5279cea03134441a23469b4bc071c61b85855e139d09d9fb3e1d9296a) |
| `pq_withdraw` (signed by the `parsec-recovery.html` code path, submitted with its exact `stellar contract invoke` command) | [`a13f3d84...589b797d`](https://stellar.expert/explorer/testnet/tx/a13f3d8451cfbcfbc1f89f718a0d30978ddbb972ab1f2f8061d914f3589b797d) |
| `CustomAccount::__check_auth` (CAP-87 ML-DSA-65 enforcing auth on CAP-85 `Vault Alpha`, `3,971,434` CPU insns, `22 ms` sign) | [`ae9318c4...8af62154`](https://stellar.expert/explorer/testnet/tx/ae9318c4777b715eef7b6a3a4c06f5948df8d057230d25c48991d2cf8af62154) |
| `activate_fleet_lockdown` (ML-DSA-65, 3 vaults frozen in 1 ledger) | [`c068c9fd...b365a97c3`](https://stellar.expert/explorer/testnet/tx/c068c9fdfcbb3bcda49125e72440e554bc80794e836e5fc4bed6ab9b365a97c3) |
| `restore_fleet_normal` (ML-DSA-65, 3 vaults restored) | [`b59f5c62...1577d7`](https://stellar.expert/explorer/testnet/tx/b59f5c62f575aa021c0617ac0374d65258e4bd68b43dc811e69c7cc04f1577d7) |

### Verified Live Measurements
- **ML-DSA-65 enforcing CPU (`activate_fleet_lockdown` & `__check_auth`):** `3,952,671` instructions for `activate_fleet_lockdown` and `3,971,434` instructions for `CustomAccount::__check_auth` on `Vault Alpha` (about 4.0% of the 100M per-transaction budget, about 4.8x a ~820k Ed25519 baseline; `22 ms` client signing).
- **Protocol 30 preview finding (`CAP-85 ExternalRef` + `CustomAccount`):** Recording-mode RPC simulation on a `CAP-85 ExternalRef` custom account currently triggers `HostError: Error(Context, InternalError)` (`host.0.storage.try_borrow_mut failed`) during auth recording. Constructing the `SorobanAuthorizationEntry` explicitly and signing in enforcing mode via `authorizeEntry` (`scripts/prove-custom-account-auth.mjs`) executes `ParsecTreasury::__check_auth` cleanly on-chain (`ae9318c4...`).
- **During lockdown:** Vault Alpha `is_lockdown_image() == true`, and `agent_spend` fails with `ContractError #100 (LockdownError::FleetEmergencyLockdown)`.
- **Red-team simulations against Vault Alpha and the price guard:** 10,000 XLM spend -> `#13 TreasuryError::PerTxCapExceeded`; unlisted recipient -> `#10 TreasuryError::RecipientNotAllowlisted`; unknown feed -> `#4 GuardError::InsufficientQuorum`.
- **Custom spend simulator (`POST /api/demo/simulate-spend`):** live Soroban simulation of `Vault Alpha.agent_spend` for any amount. `2 XLM` is allowed and returns the on-chain `usd_e7`; `20 XLM` is blocked with `#13 TreasuryError::PerTxCapExceeded`. Nothing is submitted.
- **Dual-asset price guard:** `/api/state` reads Reflector `XLM/USD` and `USDC/USD` through `parsec-price-guard`; `usdcPriceGuard.depegHealthy` is `true` while USDC stays within $0.02 of $1.00.
- **Live Protocol 30 auth re-verification (`POST /api/demo/verify-p30-auth`):** confirms tx `ae9318c4...` is `SUCCESS`, checks that Vault Alpha's guardian commitment is ML-DSA-65, reproduces the recording-mode `try_borrow_mut` failure, and runs the enforcing-mode ML-DSA-65 `SorobanAuthorizationEntry` simulation (live: `3,971,434` CPU instructions, about 1 s, 0 XLM spent, nothing submitted). The Proof Ledger card has a `Verify Live Proof on Testnet` button for it.
- **TTL guard (`pnpm extend:ttl`):** all 6 contract instances, all 5 WASM code entries, and the 10 live persistent data entries (Vault Alpha buckets, `SubAccountTotal #4021`, agent policy, delegate and cooldown entries, channel `#1` state, fleet vault registry) are kept at 535,000+ ledgers (about 31 days). Testnet rent for WASM code is high (about 0.02 to 0.04 XLM per ledger per WASM), and a transaction fee is a `uint32` (at most about 429 XLM), so `scripts/extend-ttl.mjs` pays it in fee-capped `ExtendFootprintTTL` slices and funds itself through Friendbot account merges. Extending the instances and code took 157 transactions and about 49,500 Testnet XLM; extending the 10 persistent data entries took 10 transactions (about 312 XLM) and left the `parsec-dev` sponsor with more than 5,000 XLM (9,921 XLM after the run). Candidate data keys that were never written (for example the empty Beta and Gamma buckets) are reported and skipped. See [`DIFFICULTIES.md`](DIFFICULTIES.md) for the rent math.

## Remote MCP over HTTP (`POST /mcp`)
Any MCP client can use Parsec from the live URL with no clone and no build. `apps/api` serves a stateless Streamable HTTP MCP endpoint (JSON-RPC 2.0: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`; protocol versions `2025-06-18`, `2025-03-26`, `2024-11-05`). All 9 tools come from the same shared catalog as the stdio server and run against the API's own relay, so a `parsec_simulate_spend` call over HTTP records the same audit entry and webhook as `POST /api/demo/simulate-spend`.

```bash
curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

```json
{ "mcpServers": { "parsec": { "type": "http", "url": "http://127.0.0.1:8787/mcp" } } }
```

Bad input never crashes the server: malformed JSON returns `-32700`, a non-2.0 or method-less message `-32600`, an unknown method `-32601`, and an unknown tool or out-of-bounds arguments `-32602`. A tool that fails while running returns `isError: true`. `GET /mcp` returns the capabilities and tool catalog.

## Signed Webhook & Alert Inspector
Each blocked spend simulation (`#13` -> `policy.cap_exceeded`, `#10` -> `policy.recipient_not_allowlisted`), each blocked red-team attack, and each fleet lockdown or restore (`fleet.lockdown_activated`, `fleet.restored`) emits an event with `id`, `eventType`, `timestamp`, `vault`, `errorCode`, `summary`, `payloadJson` and `signatureHeader`. `X-Parsec-Signature-256: sha256=<hex>` is the HMAC-SHA256 of the exact `payloadJson` bytes. The key comes from `PARSEC_WEBHOOK_SECRET` (at least 32 characters) or is generated per API process; only a one-way fingerprint is published.

| Route | Purpose |
|---|---|
| `GET /api/webhooks/events` | Recent signed events (newest first, max 50) and verification metadata |
| `POST /api/webhooks/verify` | `{ payloadJson, signatureHeader }` -> `{ valid }`, compared with `crypto.timingSafeEqual` |
| `POST /api/webhooks/test` | Emits a signed synthetic `policy.cap_exceeded` alert (nothing is simulated or submitted) |

Tab 2 has the inspector card: `Emit Test Policy Alert`, `Verify HMAC Signature` (Emerald `VALID HMAC-SHA256`), and `Tamper 1 Byte`, which makes the next verification show `TAMPERED -> INVALID`.

## Agent Discovery
Any agent or treasury client can learn the whole deployment in one HTTP call. The API serves:

| Route | Content type | Contents |
|---|---|---|
| `GET /llms.txt` | `text/plain` | Overview, live contract IDs, WASM hashes, endpoints, MCP tools, CLI commands, proofs, Testnet scope ([`llms.txt`](llms.txt)) |
| `GET /skill.md` | `text/markdown` | Step-by-step agent playbook: MCP connect, price checks, simulate before spend, HTTP 402 pay, `W...` verification ([`skill.md`](skill.md)) |
| `GET /.well-known/parsec.json` | `application/json` | Network, `protocolVersion` 30, contracts, MCP tool catalog with input schemas, MPP pricing, endpoint URLs |
| `GET /api/audit-log` | `application/json` | The 11 deployment proofs, every relayed tx and simulation of this API session, and a best-effort Soroban RPC `getEvents` query for Vault Alpha and Fleet Manager (with a clean fallback outside the RPC retention window) |
| `GET /api/audit-log.csv` | `text/csv` | The same audit trail as a CSV download (RFC 4180 escaping, spreadsheet formulas neutralized) |
| `POST /mcp`, `GET /mcp` | `application/json` | Remote Streamable HTTP MCP endpoint and its capabilities |
| `GET /api/webhooks/events` | `application/json` | Signed policy and kill-switch alerts |

The MCP tool catalog, the CLI help text and `/.well-known/parsec.json` are generated from one shared catalog in `@parsec/sdk` (`PARSEC_MCP_TOOLS`, `PARSEC_CLI_COMMANDS`, `PARSEC_API_ENDPOINTS`), so the advertised schemas cannot drift from the registered ones. Tab 2 of Mission Control links all four documents and shows both the remote HTTP and the local stdio MCP configuration.

## CAP-84 Sub-Account Studio (Tab 1)
`MuxedAddressStudio` derives the Vault Alpha `W...` address for any `u64` sub-account ID (presets `4021` Agent Operations, `7001` API Revenue, `9001` Partner Escrow, or any value up to `18446744073709551615`), renders it as an inline SVG QR code from the dependency-free encoder in `packages/sdk/src/qr.ts`, and previews the exact 70/20/10 stroop and USD split at the live Reflector price. Its decoder takes any `W...` StrKey and reports the base `C...` contract, the `u64` ID, and whether it targets Vault Alpha, Beta, Gamma or an external contract. Nothing is submitted.

## Plain and Technical Modes
A segmented `Plain | Technical` toggle in the header switches the hero, the 4 tab labels and captions, and the main card titles. `Plain` is the default for first-time visitors (headline `Cap what your AI agents spend.`); `Technical` shows the Protocol 30 view (`Post-Quantum AI Agent Fleet Custody on Stellar Protocol 30.` with CAP-87, CAP-84, CAP-71, SEP-40 and CAP-85 details). The choice is kept in `localStorage` and in the URL (`?mode=plain` or `?mode=technical`). Every button and metric is available in both modes.

## Fleet Exposure & Rent Savings Calculator (Tab 2)
`FleetCalculator` sits above the Live Policy Simulator. Inputs: agents in the fleet (1 to 50, default 5), treasury balance ($1,000 to $500,000, default $25,000), per-transaction cap ($1 to $500, default $50) and guardian key level (`ML-DSA-44`, `ML-DSA-65` default, `ML-DSA-87`). The math lives in `computeFleetExposure` in `@parsec/sdk` (unit tested):
- **Worst-case single-call loss:** the whole treasury without an on-chain cap, at most the per-tx cap with Parsec (`$25,000 -> $50`, a 99.8% reduction, rounded down). The cap is checked by `agent_spend` before any transfer (`#13 TreasuryError::PerTxCapExceeded`) and is also shown in XLM at the live Reflector price.
- **Emergency freeze:** N separate vault transactions versus 1 ledger (about 5 s) for the shared `CAP-85 ExternalRef` lockdown.
- **Guardian key storage:** N raw ML-DSA public keys (1,312 / 1,952 / 2,592 B) versus N 36 B commitments (97.3% / 98.2% / 98.6% saved).

## Live Stats, Guard Heartbeat & SHA-256 Snapshots
`pnpm heartbeat` (`scripts/run-live-heartbeat.mjs --runs 15`) runs consecutive read-only checks against Testnet and appends them to [`deployments/live-runs.json`](deployments/live-runs.json). Each run reads the Soroban RPC protocol and ledger, Reflector `XLM` and `USDC` through `parsec-price-guard`, Vault Alpha `get_agent_policy` and bucket balances, `agent_spend` simulations for 2 XLM (allowed) and 20 XLM (`#13`), and `parsec-fleet-manager` `get_fleet_status`. It evaluates 7 checks and stores `sha256(canonicalJson(...))` of the network, ledger, prices, policy, simulations and fleet state. Nothing is signed or submitted (0 XLM). The committed log holds 15 runs, all 7/7 PASS, at ledgers 6,388,083 to 6,388,104 (XLM $0.1105, USDC $0.9998).

| Route | Purpose |
|---|---|
| `GET /api/stats` | Live ledger, 6 contracts, 11 proofs, recorded + session heartbeat runs with re-verified fingerprints, Reflector prices and their fingerprint, MPP channel cursor, blocked attempts, 21-entry TTL status, and `sha256` of the canonical payload |
| `POST /api/stats/check` | Runs one live guard check now and adds it to this process's session history |
| `GET /api/snapshot` | Freezes the current stats payload and returns its SHA-256 and a `/?view=stats&snapshot=<sha256>` link |
| `GET /api/snapshot/:sha256` | Returns a frozen snapshot (kept in memory, up to 50 per process) |

The header `Live Stats` button opens `/?view=stats`: counters, the run log with fingerprints, `Run Live Guard Check Now`, `Copy Frozen Snapshot Link`, and `Verify SHA-256 Integrity`, which recomputes the hash in the browser with `crypto.subtle.digest("SHA-256", ...)` and shows `SHA-256 VERIFIED` when it matches. Canonical JSON sorts keys, has no whitespace, omits `undefined` members and writes bigints as decimal strings; `sha256` covers every member except itself.

## Telegram Bot (optional)
The live bot is [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot). `POST /api/telegram/webhook` turns the API into a read-only Telegram bot backed by the live relay. Nothing is signed or submitted, and `/check` goes through the same path as `POST /api/demo/simulate-spend` (session audit entry, blocked counter, signed webhook alert).

| Command | Reply |
|---|---|
| `/start`, `/help` | What Parsec does and the command list |
| `/fleet` | Live fleet mode (`NORMAL` or `LOCKDOWN`), ledger, guardian nonce, each vault's cold / tax / agent balances, Reflector XLM price |
| `/check <amount>` | Live `agent_spend` simulation of `<amount>` XLM on Vault Alpha: `ALLOWED` with the on-chain USD value, or `BLOCKED` with the contract error (for example `#13`) |
| `/stats` | The `/api/stats` counters and payload SHA-256 |
| `/proofs` | The 11 recorded proof transactions with explorer links, plus a live re-check of the `CustomAccount __check_auth` proof |

Both settings are optional environment variables (see `.env.example`):
- `PARSEC_TELEGRAM_BOT_TOKEN`: when set, replies are sent with the Bot API `sendMessage` method. When empty, the webhook runs in dry-run mode and returns the reply in its JSON response, so it can be tested without a token. The token never appears in responses or error messages.
- `PARSEC_TELEGRAM_WEBHOOK_SECRET`: when set, every request must carry the same value in `X-Telegram-Bot-Api-Secret-Token`, otherwise it gets HTTP 401. Set it whenever a token is set, and pass it as `secret_token` when registering the webhook:

```bash
curl -s "https://api.telegram.org/bot$PARSEC_TELEGRAM_BOT_TOKEN/setWebhook" \
  -d "url=https://<your-host>/api/telegram/webhook" -d "secret_token=$PARSEC_TELEGRAM_WEBHOOK_SECRET"
# Dry-run locally without a token:
curl -s -X POST http://127.0.0.1:8787/api/telegram/webhook -H 'content-type: application/json' \
  -d '{"update_id":1,"message":{"message_id":1,"chat":{"id":1},"text":"/check 20"}}'
```

`GET /api/telegram/status` reports whether a token and secret are configured (as booleans) and lists the commands. A failed `sendMessage` still answers HTTP 200 with `deliveryError`, so Telegram does not redeliver the same update in a loop.

## How to Run

### Prerequisites
- `rustc 1.100.1` (`wasm32v1-none` target)
- `stellar 30.1.0`
- `node v22.14.0` and `pnpm 10.28.0`

### Environment Configuration
Copy `.env.example` to `.env` and populate `PARSEC_*` contract IDs (automatically populated by `pnpm deploy:testnet`). Optional settings: `PARSEC_WEBHOOK_SECRET` (webhook HMAC key), `PARSEC_TELEGRAM_BOT_TOKEN` and `PARSEC_TELEGRAM_WEBHOOK_SECRET` (Telegram bot, see above). Leave them empty to use a per-process webhook key and a dry-run bot.

### Build & Test
```bash
# Rust contracts & unit/integration tests
stellar contract build
cargo test

# TypeScript SDK, CLI, MCP, API, Web UI, and Offline Recovery HTML
pnpm install
pnpm build
pnpm typecheck
pnpm test

# Committed E2E suite: API on an ephemeral port, live Testnet, read-only (also runs in CI)
pnpm test:e2e

# Launch Mission Control UI + Live MPP API Server (Vite dev server + API)
pnpm demo

# Live end-to-end checks against Stellar Testnet (PARSEC_API_PORT=8799 keeps 8787 free)
node scripts/smoke-test.mjs
node scripts/check-hygiene.mjs

# One-command read-only judge verifier (PASS/FAIL scorecard, exit 0 only on 100% PASS)
pnpm verify:judge

# 15 read-only live guard checks, SHA-256 fingerprinted, appended to deployments/live-runs.json (needs pnpm build)
pnpm heartbeat

# Keep instances, WASM code and persistent contract data live for at least 535,000 ledgers,
# then top the sponsor up to at least 5,000 XLM
pnpm extend:ttl -- --dry-run
pnpm extend:ttl

# Real MCP client -> @parsec/mcp (stdio) -> 4 live tools on Testnet
pnpm demo:mcp
```

### Single-Process Hosting (Render / Railway / Fly / VPS)
After `pnpm build`, `apps/api` detects `apps/web/dist/index.html` and serves the Mission Control UI (with SPA fallback for non-`/api/*` routes), the JSON API, and `/api/recovery-html` from one port (`PORT`, then `PARSEC_API_PORT`, default `8787`):

```bash
pnpm build
node apps/api/dist/index.js
```

The root `Dockerfile` builds the SDK, API, web UI, and offline recovery HTML into one image:

```bash
docker build -t parsec .
docker run -p 8787:8787 \
  -e PARSEC_FEE_PAYER_SECRET=<testnet-only sponsor secret> \
  -e PARSEC_MPP_ED25519_SEED_HEX=<seed matching the deployed channel commitment> \
  parsec
```

Contract IDs are read from `deployments/testnet.json`; secrets are only ever supplied as runtime environment variables.

Behind a TLS-terminating proxy (Render, a load balancer) the API trusts one proxy hop and builds every absolute URL in `/.well-known/parsec.json`, `GET /mcp`, `/llms.txt` and `/skill.md` from the real `https://` origin (`X-Forwarded-Proto`, or any `*.onrender.com` host). The served docs replace the local `http://127.0.0.1:8787` examples with that origin; the files on disk keep the local ones.

`GET /api/state` combines several Soroban RPC reads (about 2 s), so it sits behind a 15-second in-memory stale-while-revalidate cache. The live server starts one warm-up load at boot. The `X-Parsec-Cache` response header reports `MISS` (loaded now), `HIT` (served from memory) or `STALE` (served from memory while one background load refreshes it). Any relayed mutation (`/api/mpp/settle`, `/api/demo/deposit-muxed`, `/api/demo/qday-lockdown`, `/api/demo/qday-restore`) drops the cached value, and `GET /api/state?fresh=1` always reads the chain:

```bash
curl -s -o /dev/null -D - http://127.0.0.1:8787/api/state | grep -i x-parsec-cache
curl -s -o /dev/null -D - "http://127.0.0.1:8787/api/state?fresh=1" | grep -i x-parsec-cache
```

## CLI & MCP Quickstart

### CLI (`@parsec/cli`)
```bash
parsec keygen --alg ml-dsa-65
parsec muxed CAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSM2N 4021
parsec decode WAFKODK5FZF7OT4XCTRNP5SIZVPOXR2M22EZZ3D4Q26K2EJCVMGCSAAAAAAAAAAPWVKFG
parsec price --asset XLM
parsec discover http://127.0.0.1:8787
# HTTP 402 challenge -> SSE voucher stream -> on-chain settle_voucher + reconcile
parsec pay http://127.0.0.1:8787/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle
parsec fleet status
parsec demo
```

### MCP Server (`@parsec/mcp`, local stdio)
The same 9 tools are also available remotely at `POST /mcp` (see "Remote MCP over HTTP" above).

```json
{
  "mcpServers": {
    "parsec": {
      "command": "node",
      "args": ["<parsec-checkout>/packages/mcp/dist/index.js"],
      "env": { "PARSEC_API_URL": "http://127.0.0.1:8787" }
    }
  }
}
```

Contract IDs are read from `deployments/testnet.json` (resolved relative to the server file, so any working directory works) or from `PARSEC_PRICE_GUARD_ID`, `PARSEC_FLEET_MANAGER_ID`, and `PARSEC_CHANNEL_ID`. The server registers 9 tools from the shared catalog: `parsec_network_status`, `parsec_create_muxed_address`, `parsec_decode_muxed_address`, `parsec_check_price_guard`, `parsec_stream_mpp_call`, `parsec_simulate_agent_spend`, `parsec_simulate_spend`, `parsec_verify_p30_auth`, and `parsec_fleet_status`. Inputs are validated against the catalog bounds (for example `maxTokens` 1 to 120, `amountXlm` in `(0, 1000000]`), and failures come back as MCP error results with a one-line reason. Tab 2 of Mission Control has copy buttons for this block and the `parsec pay` command. `pnpm demo:mcp` (`scripts/mcp-agent-demo.mjs`) runs a real MCP client against the built server: it starts a temporary API on an ephemeral port (or uses `PARSEC_API_URL`) and calls `parsec_network_status`, `parsec_check_price_guard` (XLM and USDC), `parsec_simulate_agent_spend` (`over_usd_cap` -> `#13`), and `parsec_stream_mpp_call` (HTTP 402 -> SSE vouchers). It exits `0` only when all calls pass.

## What Parsec Enforces, and What It Doesn't
- **Enforced on-chain:** `ML-DSA-44/65/87` guardian verification (`CAP-87`), `W...` muxed sub-account waterfall partitioning (`CAP-84`), `CAP-71` delegated agent policies, `SEP-40` median/staleness/divergence USD caps, monotonic MPP voucher settlement, and `CAP-85` timelocked upgrades vs 1-block emergency lockdown.
- **Not enforced by contracts:** Stellar's outer transaction envelope still requires a classical Ed25519 `G...` fee-payer signature at Stage 1; post-quantum verification occurs inside Soroban `__check_auth` and contract entry points. The Testnet relay in `apps/api` uses a Testnet-only sponsor account (`PARSEC_FEE_PAYER_SECRET`) for walletless demonstrations. This codebase is an unaudited hackathon implementation.

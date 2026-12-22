# PARSEC

![Parsec CI](https://github.com/bck-stack/parsec/actions/workflows/ci.yml/badge.svg)

**On-chain USD spending guardrails and a 1-ledger post-quantum kill switch for AI agent treasuries on Stellar Protocol 30.**

Parsec is a post-quantum treasury with CAP-84 `W...` sub-accounts and a policy-bound, pay-per-token `MPP` payment channel, built natively on Stellar Protocol 30 ("Bell").

## Live Links

| What | Link |
|---|---|
| Live App (Mission Control) | https://parsec-treasury.onrender.com |
| Live Stats & SHA-256 Heartbeat | https://parsec-treasury.onrender.com/?view=stats |
| Remote MCP Endpoint (Streamable HTTP) | https://parsec-treasury.onrender.com/mcp |
| Live Telegram Bot | [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot) (https://t.me/parsec_treasury_bot) |
| Agent Discovery | [`/llms.txt`](https://parsec-treasury.onrender.com/llms.txt), [`/skill.md`](https://parsec-treasury.onrender.com/skill.md), [`/.well-known/parsec.json`](https://parsec-treasury.onrender.com/.well-known/parsec.json) |

Everything runs against live Stellar Testnet contracts (unaudited, Testnet only). The served discovery documents use the live `https://` origin; local examples below use `http://127.0.0.1:8787`.

## Who Uses Parsec & When

- **Teams running autonomous trading, ops or support agents with a Stellar treasury.** Each agent key gets its own on-chain per-transaction and daily USD cap (priced by Reflector SEP-40), a recipient allowlist and a cooldown. A leaked agent key can lose at most one capped payment, not the treasury.
- **DAOs and fintechs with multi-vault custody.** One guardian key (ML-DSA-65, stored as a 36-byte commitment) freezes every vault in the fleet in one ledger through CAP-85 `ExternalRef`, and normal upgrades wait behind a 14-day timelock with an explicit on-chain event.
- **API sellers that charge AI agents per token or per call.** A buyer locks a USD-capped deposit in `parsec-channel`, signs one Ed25519 voucher per token off-chain, and the seller settles the last voucher in a single transaction into a `W...` sub-account that splits revenue 70/20/10 (cold, tax reserve, agent hot).

Use it when an agent can move money without a human in the loop, or when a key compromise (classical or quantum) must be contained in seconds.

## 5-Step Judging Quick Start (2 minutes, 0 setup)

1. Open https://parsec-treasury.onrender.com, Tab 1, press `Stream 40 Tokens`, then `Settle On-Chain`: your browser signs the vouchers, the API verifies each one, and `settle_voucher` + `reconcile_direct_muxed_deposit` land on Testnet with explorer links.
2. Hit the HTTP 402 gate. Without a voucher it answers `402` with a `WWW-Authenticate: Stellar-MPP` challenge; a forged voucher gets `401`:
   ```bash
   curl -s -i -X POST https://parsec-treasury.onrender.com/api/mpp/inference
   curl -s -X POST https://parsec-treasury.onrender.com/api/mpp/inference -H 'Authorization: Stellar-Voucher {"channelId":"1","cumulativeStroops":"10000","seq":999999,"sigHex":"00000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000"}'
   ```
3. Watch the on-chain cap block a spend (live Soroban simulation, nothing submitted): 2 XLM is allowed, 20 XLM fails with `#13 PerTxCapExceeded`.
   ```bash
   curl -s -X POST https://parsec-treasury.onrender.com/api/demo/simulate-spend -H 'content-type: application/json' -d '{"amountXlm":20}'
   ```
4. Tab 3: `Lock All 3 Vaults (1 Ledger)`, then `Restore Normal Fleet` (the API signs only these two actions with its server-held Testnet guardian key and auto-restores after 120 s). `Test Browser ML-DSA-65 Signing (Local Ephemeral Key)` shows the 3,309-byte signature and the sign latency in your browser. The same lockdown by API:
   ```bash
   curl -s -X POST https://parsec-treasury.onrender.com/api/qday/lockdown -H 'content-type: application/json' -d '{"useDemoGuardian":true}'
   curl -s -X POST https://parsec-treasury.onrender.com/api/qday/restore -H 'content-type: application/json' -d '{"useDemoGuardian":true}'
   ```
5. Check the live heartbeat and its SHA-256: https://parsec-treasury.onrender.com/?view=stats, or
   ```bash
   curl -s https://parsec-treasury.onrender.com/api/stats
   curl -s -X POST https://parsec-treasury.onrender.com/api/stats/check
   ```
   With a clone, `pnpm install && pnpm build && pnpm verify:judge` runs the full read-only scorecard.

## What Is Live On-Chain vs What Is Simulated

| Piece | Status |
|---|---|
| 5 Soroban contracts (`parsec-price-guard`, `parsec-treasury` x3 vaults, `parsec-fleet-manager`, `parsec-channel`, `parsec-lockdown-wasm` standby image) | Live on Stellar Testnet |
| Reflector SEP-40 `XLM/USD` and `USDC/USD` through `parsec-price-guard` (median, staleness, divergence) | Live reads on Testnet |
| CAP-87 ML-DSA-44/65/87 guardian verification (`env.crypto().ml_dsa_*_verify`) | Live on Testnet |
| CAP-85 `ExternalRef` 1-ledger fleet lockdown and restore | Live on Testnet |
| CAP-71 `delegate_auth` `agent_spend` with per-delegate USD limits | Live on Testnet (Proof #12) |
| CAP-84 `W...` muxed deposits and the 70/20/10 waterfall | Live on Testnet |
| MPP vouchers: client-side Ed25519 signing, server-side verification, on-chain `settle_voucher` | Live; settlement is a real Testnet transaction |
| Text returned by the MPP token stream and `/api/mpp/inference` | Simulated: a deterministic text corpus, not a hosted language model ("Deterministic Metered Token Stream (HTTP 402 Pay-Per-Token Demo)") |
| Shared demo lockdown / restore | Signed by a server-held Testnet guardian key (`PARSEC_GUARDIAN_SEED_HEX`) that only signs `fleet_lock` / `fleet_rest`, so the public demo cannot be hijacked; auto-restored after 120 s |
| `Test Browser ML-DSA-65 Signing` button | Runs only in your browser with a throwaway key; nothing is sent |
| Red-team presets, spend simulator, Telegram `/check`, heartbeat | Live Soroban simulations; nothing is submitted (0 XLM) |
| Transaction envelope | Classical Ed25519 Testnet fee payer (Stellar Stage 1); post-quantum checks run inside Soroban |
| Audit status | Unaudited hackathon code, Testnet only |

## Problem and Solution

AI agents and automated treasuries on public blockchains face four compounding gaps:
1. **Classical signature exposure:** Ed25519 keys are vulnerable to future cryptographically relevant quantum computers, while storing raw 1.3 to 2.6 KB post-quantum public keys on-chain inflates storage rent.
2. **Per-customer contract sprawl:** Deploying one smart-account contract per invoice or AI agent multiplies deployment fees and state bloat.
3. **Unbounded agent & streaming spend:** Off-chain payment channels and delegated keys lack real-time USD caps, recipient allowlists, velocity limits, and oracle manipulation checks.
4. **Silent fleet upgrades and web downtime:** Shared contract bytecode upgrades can occur without explicit child-contract events, and web frontends can go offline during emergencies.

**Parsec** closes all four gaps in one unified Protocol 30 system:
- **CAP-87 (`ML-DSA-44/65/87`) Rent-Optimized Custody:** Stores 36-byte `PqKeyCommitment` (`param_set` + `sha256(public_key)`) instead of raw 1,952-byte keys, verifying FIPS 204 signatures via `env.crypto().ml_dsa_*_verify()` under context `b"parsec/v1"`.
- **CAP-84 (`W...`) Omnibus Sub-Accounts:** One `parsec-treasury` contract serves unlimited `W...` sub-accounts and partitions every deposit into `ColdPq` (70%), time-locked `TaxReserve` (20%), and `AgentHot` (10%).
- **CAP-71 (`delegate_auth`) + SEP-40 Price Guard + `MPP` Streaming:** Streams off-chain Ed25519 vouchers at 0 gas per token. The channel USD cap is enforced when the funder locks funds (`open_channel`, `top_up`); settlement only checks the voucher, so a recipient can always settle work already signed for. Agent spends enforce medianized SEP-40 USD caps, allowlists and velocity limits per agent and per CAP-71 delegate.
- **CAP-85 (`ExternalRef`) Atomic Fleet Lockdown + Offline Recovery:** Requires ML-DSA authorization + timelock + explicit events for normal upgrades, enables a 1-block O(1) fleet freeze to `parsec-lockdown-wasm`, and ships a zero-CDN `recovery/parsec-recovery.html` offline signer.

```mermaid
flowchart LR
    Client["CLI / MCP / Browser"] -->|"HTTP 402 + Ed25519 Vouchers"| API["MPP Streaming API"]
    API -->|"settle_voucher"| Channel["parsec-channel"]
    Channel -->|"W... Muxed Transfer"| Treasury["parsec-treasury (70/20/10)"]
    Channel -->|"USD cap at open / top_up"| Guard["parsec-price-guard (SEP-40)"]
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
| `parsec-price-guard` (live Reflector SEP-40) | [`CBGV4UVXFEL7RT2YPRSBHHPLYBMRJ7VFBJHGKXLB4VOW52DMD6NTIPXT`](https://stellar.expert/explorer/testnet/contract/CBGV4UVXFEL7RT2YPRSBHHPLYBMRJ7VFBJHGKXLB4VOW52DMD6NTIPXT) | `e742b6060c2b85b1e8c7acc6eeaf622ceb0a3f88cfeb59b89cade1539ed12f3f` |
| `parsec-fleet-manager` | [`CA5MKVWIOYIS6MPVMMBNE4K5O3J7DBCUGRRWUFV2UHXMUPAQTDPISJR3`](https://stellar.expert/explorer/testnet/contract/CA5MKVWIOYIS6MPVMMBNE4K5O3J7DBCUGRRWUFV2UHXMUPAQTDPISJR3) | `e65103f17a67826fa1a967348afd1ec176e80d336c354083b91b65e5a3e9f3e1` |
| `parsec-channel` | [`CDJP3QLKAXL2XVHICRSFRZBHDC77T3VLK4S3E7T4JI67HJFR3RZHLDGT`](https://stellar.expert/explorer/testnet/contract/CDJP3QLKAXL2XVHICRSFRZBHDC77T3VLK4S3E7T4JI67HJFR3RZHLDGT) | `fdb508d4e3d805fe683af1027ce5ce49360c5cd73dcd87434101fdd3da9a60a2` |
| `Vault Alpha` (`parsec-treasury`) | [`CCS54C3IMKY5Q245BZYQ3ZQHFDRXI4AZ23BSBXQTJOQVCCEMWE7BDORO`](https://stellar.expert/explorer/testnet/contract/CCS54C3IMKY5Q245BZYQ3ZQHFDRXI4AZ23BSBXQTJOQVCCEMWE7BDORO) | `0794ca4920daa98bc206f9bcecb12871caddd28bfd795102bd3ac141b89a61ca` |
| `Vault Beta` (`parsec-treasury`) | [`CCBAMNWPCCJASWHMNVHUEXL3EJTHPSKBIRZRTYLKPK5PZPBPTQCOR3NC`](https://stellar.expert/explorer/testnet/contract/CCBAMNWPCCJASWHMNVHUEXL3EJTHPSKBIRZRTYLKPK5PZPBPTQCOR3NC) | `0794ca4920daa98bc206f9bcecb12871caddd28bfd795102bd3ac141b89a61ca` |
| `Vault Gamma` (`parsec-treasury`) | [`CC4XWP6F5G57J6PWTEUUZMCQ7GN55HU37I6BROZZ5ZB26CAMI27EGRF3`](https://stellar.expert/explorer/testnet/contract/CC4XWP6F5G57J6PWTEUUZMCQ7GN55HU37I6BROZZ5ZB26CAMI27EGRF3) | `0794ca4920daa98bc206f9bcecb12871caddd28bfd795102bd3ac141b89a61ca` |
| `parsec-lockdown-wasm` | Standby CAP-85 emergency image | `611cb77af85a1b0cb3b433b7ca526b93993345ae77f64fccf195e822f65e4b8c` |
| Sample `W...` sub-account (`#4021`) | `WCS54C3IMKY5Q245BZYQ3ZQHFDRXI4AZ23BSBXQTJOQVCCEMWE7BCAAAAAAAAAAPWWWJM` | - |

### Verified Testnet Proof Transactions
| Proof Flow | Verified Transaction |
|---|---|
| `deposit_muxed` (`W... #4021`, 30 XLM -> 70/20/10 split) | [`e5e1e8bc...3bcce17a`](https://stellar.expert/explorer/testnet/tx/e5e1e8bc07f538ec3f339da54670e1bb9213bed199e75a3585d7a64e3bcce17a) |
| `pq_set_agent_policy` (ML-DSA-65 signed; $1.00/tx, $5.00/day, allowlist = sponsor) | [`a606d0cb...63972b3`](https://stellar.expert/explorer/testnet/tx/a606d0cb5974519ae73ec42e6ffbf6c574793df3c8c0e228fd576e56c63972b3) |
| `agent_spend` (0.01 XLM, SEP-40 bounded, CAP-71 policy) | [`4920b06f...364a642`](https://stellar.expert/explorer/testnet/tx/4920b06ffd99d5e175bb166a2b014ed938d967c01121c8bf8180e2412364a642) |
| Proof #12: live CAP-71 `delegate_auth` `agent_spend` (Vault Alpha -> agent key, 0.01 XLM, `7,766,436` CPU insns) | [`6a648268...91bd3dd`](https://stellar.expert/explorer/testnet/tx/6a648268ffe1bb60556d1020283f16d8ec74417968c6717d87660828e91bd3dd) |
| `open_channel` (`#1`, XLM SAC, SEP-40 USD cap) | [`590b647b...ea7a11e`](https://stellar.expert/explorer/testnet/tx/590b647bce0cc54a95b3a8bad5330298f6c4513c896d72ac39bdfc483ea7a11e) |
| `settle_voucher` (10-token off-chain stream -> 1 on-chain tx) | [`cc8aba6f...73ce47f`](https://stellar.expert/explorer/testnet/tx/cc8aba6fa595fd2e303dd4d753cce6ae5d7587c8aaf587666ae545b4973ce47f) |
| `reconcile_direct_muxed_deposit` (reconciler-authorized delta -> DefaultSplit 70/20/10) | [`49d54332...a15b711`](https://stellar.expert/explorer/testnet/tx/49d543326949ae29bb854c75624c58f9b76f66a839e77114537116e3fa15b711) |
| `pq_withdraw` (ML-DSA-65, 0.1 XLM from `ColdPq`, `@parsec/sdk` signer) | [`0864254a...bf2bba7`](https://stellar.expert/explorer/testnet/tx/0864254abf7abe855169014af1fd82eae92c1e3f4c690bf71fd0bff9fbf2bba7) |
| `pq_withdraw` (signed by the `parsec-recovery.html` code path, submitted with its exact `stellar contract invoke` command) | [`13f6efa5...a0d7974a`](https://stellar.expert/explorer/testnet/tx/13f6efa5bc7c7c821d0da043967da7cbb706a13a84bf718ae471dbd9a0d7974a) |
| `CustomAccount::__check_auth` (CAP-87 ML-DSA-65 enforcing auth on CAP-85 `Vault Alpha`, `4,031,622` CPU insns, `38 ms` sign) | [`6f7f1e8e...fb0ceaf0`](https://stellar.expert/explorer/testnet/tx/6f7f1e8e6fdad6993fb367b8092dbaacc2f67d63cd1b5f9894b5200efb0ceaf0) |
| `activate_fleet_lockdown` (ML-DSA-65, 3 vaults frozen in 1 ledger) | [`70819486...5703c22b`](https://stellar.expert/explorer/testnet/tx/7081948607c5e40933d8a431790fd28882b544d063480011ebe85df25703c22b) |
| `restore_fleet_normal` (ML-DSA-65, 3 vaults restored) | [`12067be3...15e3909`](https://stellar.expert/explorer/testnet/tx/12067be3f8a370b8183a8a7d2f94eea63fc65115aaab70c42314b634515e3909) |

### Verified Live Measurements
- **ML-DSA-65 enforcing CPU (`activate_fleet_lockdown` & `__check_auth`):** `3,958,780` instructions for `activate_fleet_lockdown` and `4,031,622` instructions for `CustomAccount::__check_auth` on `Vault Alpha` (about 4.0% of the 100M per-transaction budget, about 4.8x to 4.9x a ~820k Ed25519 baseline; `38 ms` client signing).
- **Protocol 30 preview finding (`CAP-85 ExternalRef` + `CustomAccount`):** Recording-mode RPC simulation on a `CAP-85 ExternalRef` custom account currently triggers `HostError: Error(Context, InternalError)` (`host.0.storage.try_borrow_mut failed`) during auth recording. Constructing the `SorobanAuthorizationEntry` explicitly and signing in enforcing mode via `authorizeEntry` (`scripts/prove-custom-account-auth.mjs`) executes `ParsecTreasury::__check_auth` cleanly on-chain (`6f7f1e8e...`).
- **During lockdown:** Vault Alpha `is_lockdown_image() == true`, and `agent_spend` fails with `ContractError #100 (LockdownError::FleetEmergencyLockdown)`.
- **Red-team simulations against Vault Alpha and the price guard:** 10,000 XLM spend -> `#13 TreasuryError::PerTxCapExceeded`; unlisted recipient -> `#10 TreasuryError::RecipientNotAllowlisted`; unknown feed -> `#4 GuardError::InsufficientQuorum`; token-symbol spoof -> `#21 TreasuryError::InvalidAssetSymbol`.
- **Custom spend simulator (`POST /api/demo/simulate-spend`):** live Soroban simulation of `Vault Alpha.agent_spend` for any amount. `2 XLM` is allowed and returns the on-chain `usd_e7`; `20 XLM` is blocked with `#13 TreasuryError::PerTxCapExceeded`. Nothing is submitted.
- **Dual-asset price guard:** `/api/state` reads Reflector `XLM/USD` and `USDC/USD` through `parsec-price-guard`; `usdcPriceGuard.depegHealthy` is `true` while USDC stays within $0.02 of $1.00.
- **Live Protocol 30 auth re-verification (`POST /api/demo/verify-p30-auth`):** confirms tx `6f7f1e8e...` is `SUCCESS`, checks that Vault Alpha's guardian commitment is ML-DSA-65, reproduces the recording-mode `try_borrow_mut` failure, and runs the enforcing-mode ML-DSA-65 `SorobanAuthorizationEntry` simulation (live: `4,031,622` CPU instructions, about 1 s, 0 XLM spent, nothing submitted). The Proof Ledger card has a `Verify Live Proof on Testnet` button for it.
- **TTL guard (`pnpm extend:ttl`):** all 6 contract instances, all 5 WASM code entries, and the 20 live persistent data entries (Vault Alpha buckets, `SubAccountTotal #4021`, agent policy, delegate and cooldown entries, token symbol bindings across all 3 vaults, channel `#1` state, `FleetVaultAt` entries) are kept at 535,000+ ledgers (about 31 days). Testnet rent for WASM code is high (about 0.02 to 0.04 XLM per ledger per WASM), and a transaction fee is a `uint32` (at most about 429 XLM), so `scripts/extend-ttl.mjs` pays it in fee-capped `ExtendFootprintTTL` slices and funds itself through Friendbot account merges. Candidate data keys that were never written (for example the empty Beta and Gamma buckets) are reported and skipped. See [`DIFFICULTIES.md`](DIFFICULTIES.md) for the rent math.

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
| `GET /api/audit-log` | `application/json` | The 12 deployment proofs, every relayed tx and simulation of this API session, and a best-effort Soroban RPC `getEvents` query for Vault Alpha and Fleet Manager (with a clean fallback outside the RPC retention window) |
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
`pnpm heartbeat` (`scripts/run-live-heartbeat.mjs --runs 15`) runs consecutive read-only checks against Testnet and appends them to [`deployments/live-runs.json`](deployments/live-runs.json). Each run reads the Soroban RPC protocol and ledger, Reflector `XLM` and `USDC` through `parsec-price-guard`, Vault Alpha `get_agent_policy` and bucket balances, `agent_spend` simulations for 2 XLM (allowed) and 20 XLM (`#13`), and `parsec-fleet-manager` `get_fleet_status`. It evaluates 7 checks plus an 8th guardian commitment check (Vault Alpha `get_guardian` and the fleet manager guardian must equal the pinned `guardianPkHashHex` in `deployments/testnet.json`, so any guardian change fails the run), and stores `sha256(canonicalJson(...))` of the network, ledger, prices, policy, simulations, fleet state and guardian commitments. Nothing is signed or submitted (0 XLM). The committed log holds 15 runs recorded against the Round-2 hardened fleet, all 8/8 PASS (including the pinned guardian commitment check), at ledgers 6,391,586 to 6,391,605 (XLM $0.1160, USDC $0.9998-$0.9999).

| Route | Purpose |
|---|---|
| `GET /api/stats` | Live ledger, 6 contracts, 12 proofs, recorded + session heartbeat runs with re-verified fingerprints, Reflector prices and their fingerprint, MPP channel cursor, blocked attempts, 31-entry TTL status, and `sha256` of the canonical payload |
| `POST /api/stats/check` | Runs one live guard check now and adds it to this process's session history |
| `GET /api/snapshot` | Freezes the current stats payload and returns its SHA-256 and a `/?view=stats&snapshot=<sha256>` link |
| `GET /api/snapshot/:sha256` | Returns a frozen snapshot (kept in memory, up to 50 per process) |

The header `Live Stats` button opens `/?view=stats`: counters, the run log with fingerprints, `Run Live Guard Check Now`, `Copy Frozen Snapshot Link`, and `Verify SHA-256 Integrity`, which recomputes the hash in the browser with `crypto.subtle.digest("SHA-256", ...)` and shows `SHA-256 VERIFIED` when it matches. Canonical JSON sorts keys, has no whitespace, omits `undefined` members and writes bigints as decimal strings; `sha256` covers every member except itself.

## Telegram Bot & Mini App (optional)
The live bot is [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot). `POST /api/telegram/webhook` turns the API into a read-only Telegram bot backed by the live relay. Nothing is signed or submitted (0 XLM), and `/check` goes through the same path as `POST /api/demo/simulate-spend` (session audit entry, blocked counter, signed webhook alert). Replies are HTML cards (`parse_mode: "HTML"`, every dynamic value escaped) in the Mission Control style: `<b>` headings, `<code>` values, a `<pre>` vault table, and explicit `NORMAL` / `LOCKDOWN` / `ALLOWED` / `BLOCKED` badges.

| Command | Card | Inline keyboard |
|---|---|---|
| `/start` | 3-line summary (on-chain per-tx USD cap, 70/20/10 cold / tax / agent split, 1-ledger CAP-85 fleet lockdown) and the command list | `Open Parsec Mission Control` (`/?tg=1`); `Red-Team Simulator` (`?tab=redteam`), `Live Proofs` (`?tab=proofs`); `Fleet Status` (`cb:fleet`), `Check 20 XLM` (`cb:check:20`), `Live Stats` (`cb:stats`) |
| `/help` | The command list | `Open Parsec Mission Control`; `Fleet Status`, `Check 20 XLM`, `Live Stats`; `Proof Ledger` (`cb:proofs`) |
| `/fleet` | `PARSEC FLEET TELEMETRY`: mode `NORMAL` or `LOCKDOWN`, ledger, protocol, vaults, guardian nonce, Alpha / Beta / Gamma totals with `cold / tax / agent` XLM, Reflector XLM/USD | `Open Fleet & Lockdown` (`?tab=qday`), `Refresh Fleet` (`cb:fleet`) |
| `/check <amount>` | `ALLOWED` or `BLOCKED · TreasuryError::PerTxCapExceeded (#13)`, amount, USD value, per-tx cap, live simulation note | `Open Red-Team Console` (`?tab=redteam`); `Test 2 XLM` (`cb:check:2`), `Test 20 XLM` (`cb:check:20`) |
| `/stats` | The `/api/stats` counters and the payload `SHA-256` | `Open Live Stats` (`?view=stats`), `Refresh Stats` (`cb:stats`) |
| `/proofs` | The 12 recorded proof transactions with `Explorer` links, plus a live re-check of the `CustomAccount __check_auth` proof | `Open Proof Ledger` (`?tab=proofs`) |

- **Callback buttons:** `callback_query` updates with `cb:fleet`, `cb:check:<amount>`, `cb:stats`, `cb:proofs` and `cb:help` run the exact same read-only handlers as the typed commands. The API first calls `answerCallbackQuery` (best-effort, stops the button spinner) and then sends the card. Any other `callback_data` is answered with `Unknown action` and nothing else.
- **Mini App buttons:** the origin comes from `PARSEC_PUBLIC_ORIGIN` or, when unset, the request (`Host` + `X-Forwarded-Proto`). On an `https://` origin, the buttons above are Telegram `web_app` buttons (plain `url` buttons in group chats, where Telegram rejects `web_app`). On an `http://` origin (local runs, tests) they are left out and the callback buttons still work.
- **Interactive demos stay in the Mini App:** the Red-Team simulation, the 1-block Q-Day lockdown and the client-signed MPP stream are never driven from the bot; its buttons deep-link into the matching Mission Control tab instead.

The Mini App is the same Mission Control SPA opened at `/?tg=1`. `apps/web/src/telegramWebApp.ts` is a self-hosted, zero-dependency bridge (Parsec does not load `telegram-web-app.js` from Telegram's CDN): it uses `window.Telegram.WebApp` when a client injected it, otherwise `window.TelegramWebviewProxy.postEvent` (mobile and desktop) or `window.parent.postMessage` to a `telegram.org` parent (web), and sends `web_app_ready`, `web_app_expand`, `web_app_set_header_color` and `web_app_set_background_color` (`#090C12`). It sets `<html data-tg="1">`, which hides the header's external bot link and recovery download (still in tab 4), compacts the header, and adds safe-area padding. Deep links: `?tab=mpp` (tab 1), `?tab=redteam` (tab 2), `?tab=qday` (tab 3, fleet drawer open), `?tab=vault` (tab 4), `?tab=proofs` (Proof Ledger) and `?view=stats`. Checked in headless Chrome: 0 px horizontal overflow at 390x844 and a single-row header at 1440x900.

Both bot settings are optional environment variables (see `.env.example`):
- `PARSEC_TELEGRAM_BOT_TOKEN`: when set, replies are sent with the Bot API `sendMessage` method (`parse_mode: "HTML"`, `reply_markup.inline_keyboard`) and button presses are acknowledged with `answerCallbackQuery`. When empty, the webhook runs in dry-run mode and returns the reply, `parseMode` and `replyMarkup` in its JSON response, so it can be tested without a token. The token never appears in responses or error messages.
- `PARSEC_TELEGRAM_WEBHOOK_SECRET`: when set, every request must carry the same value in `X-Telegram-Bot-Api-Secret-Token`, otherwise it gets HTTP 401. Set it whenever a token is set, and pass it as `secret_token` when registering the webhook.
- `PARSEC_PUBLIC_ORIGIN` (optional): the public `https://` origin used for links and `web_app` buttons.

```bash
curl -s "https://api.telegram.org/bot$PARSEC_TELEGRAM_BOT_TOKEN/setWebhook" \
  -d "url=https://<your-host>/api/telegram/webhook" -d "secret_token=$PARSEC_TELEGRAM_WEBHOOK_SECRET" \
  -d 'allowed_updates=["message","callback_query"]'
# Optional: open the Mini App from the bot's menu button.
curl -s "https://api.telegram.org/bot$PARSEC_TELEGRAM_BOT_TOKEN/setChatMenuButton" -H 'content-type: application/json' \
  -d '{"menu_button":{"type":"web_app","text":"Mission Control","web_app":{"url":"https://<your-host>/?tg=1"}}}'
# Dry-run locally without a token (a command, then a button press):
curl -s -X POST http://127.0.0.1:8787/api/telegram/webhook -H 'content-type: application/json' \
  -d '{"update_id":1,"message":{"message_id":1,"chat":{"id":1},"text":"/check 20"}}'
curl -s -X POST http://127.0.0.1:8787/api/telegram/webhook -H 'content-type: application/json' \
  -d '{"update_id":2,"callback_query":{"id":"1","from":{"id":1},"message":{"message_id":1,"chat":{"id":1,"type":"private"}},"data":"cb:fleet"}}'
```

`GET /api/telegram/status` reports whether a token and secret are configured (as booleans), the commands, `miniAppSupported: true`, `callbackQueriesSupported: true`, `menuButtonUrl` (`<origin>/?tg=1`), `webAppButtons` (true on HTTPS), the deep-link tabs and the callback values. A failed `sendMessage` still answers HTTP 200 with `deliveryError`, so Telegram does not redeliver the same update in a loop.

**Framing and CSP.** The SPA and every API response send `Content-Security-Policy: default-src 'self'; script-src 'self'; ...; frame-ancestors 'self' https://web.telegram.org https://*.telegram.org`, so Telegram Web can frame the Mini App while no external or inline script can run. The offline recovery signer (`GET /recovery`, served inline, and the `GET /api/recovery-html` download) keeps `X-Frame-Options: DENY` and `default-src 'none'; script-src 'sha256-...'; style-src 'sha256-...'; connect-src 'none'; ...; frame-ancestors 'none'`, with the hashes computed from the built file.

## How to Run

### Prerequisites
- `rustc 1.100.1` (`wasm32v1-none` target)
- `stellar 30.1.0`
- `node v22.14.0` and `pnpm 10.28.0`

### Environment Configuration
Copy `.env.example` to `.env` and populate `PARSEC_*` contract IDs (automatically populated by `pnpm deploy:testnet`). Optional settings: `PARSEC_WEBHOOK_SECRET` (webhook HMAC key), `PARSEC_TELEGRAM_BOT_TOKEN`, `PARSEC_TELEGRAM_WEBHOOK_SECRET` and `PARSEC_PUBLIC_ORIGIN` (Telegram bot and Mini App, see above). Leave them empty to use a per-process webhook key and a dry-run bot.

- **Zero-secret local startup:** with `PARSEC_FEE_PAYER_SECRET` unset, the API generates an ephemeral Testnet keypair in memory, funds it through Friendbot on the first write, and logs only its public key. Read-only routes spend 0 XLM and need no funded account. `reconcile_direct_muxed_deposit` still needs the guardian-registered reconciler (the deployer), so with an ephemeral payer `POST /api/mpp/settle` settles on-chain and reports the reconcile step as not applied.
- **`PARSEC_GUARDIAN_SEED_HEX`:** the shared fleet's ML-DSA-65 guardian seed. `pnpm deploy:testnet` generates a fresh random seed per deployment and writes it only to the gitignored `.env`. With it, `POST /api/qday/lockdown` and `/api/qday/restore` accept `{ "useDemoGuardian": true }`; without it they accept only a caller-signed `publicKeyHex`, `signatureHex` and `nonce`. The API never exposes `pq_rotate_guardian`, `pq_withdraw` or `propose_fleet_upgrade`.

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

Current results: `cargo test` 138 Rust tests (29 channel, 20 fleet manager, 8 lockdown, 17 price guard, 54 treasury, 10 types); `pnpm test` 350 TypeScript tests (120 `@parsec/sdk`, 30 `@parsec/cli`, 19 `@parsec/mcp`, 181 `@parsec/api`, including 25 in `apps/api/test/telegram.test.ts`); `pnpm test:e2e` 22/22 checks and `pnpm verify:judge` 18/18 checks (100% PASS) against the live Round-2 Testnet fleet.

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
  -e PARSEC_GUARDIAN_SEED_HEX=<private Testnet guardian seed written to .env by pnpm deploy:testnet> \
  parsec
```

Contract IDs are read from `deployments/testnet.json`; secrets are only ever supplied as runtime environment variables.

Behind a TLS-terminating proxy (Render, a load balancer) the API trusts one proxy hop and builds every absolute URL in `/.well-known/parsec.json`, `GET /mcp`, `/llms.txt` and `/skill.md` from the real `https://` origin (`X-Forwarded-Proto`, or any `*.onrender.com` host). The served docs replace the local `http://127.0.0.1:8787` examples with that origin; the files on disk keep the local ones.

`GET /api/state` combines several Soroban RPC reads (about 2 s), so it sits behind a 15-second in-memory stale-while-revalidate cache. The live server starts one warm-up load at boot. The `X-Parsec-Cache` response header reports `MISS` (loaded now), `HIT` (served from memory) or `STALE` (served from memory while one background load refreshes it). Any relayed mutation (`/api/mpp/settle`, `/api/demo/deposit-muxed`, `/api/qday/lockdown`, `/api/qday/restore` and their `/api/demo/qday-*` aliases) drops the cached value, and `GET /api/state?fresh=1` always reads the chain:

```bash
curl -s -o /dev/null -D - http://127.0.0.1:8787/api/state | grep -i x-parsec-cache
curl -s -o /dev/null -D - "http://127.0.0.1:8787/api/state?fresh=1" | grep -i x-parsec-cache
```

## CLI & MCP Quickstart

### CLI (`@parsec/cli`)
```bash
parsec keygen --alg ml-dsa-65
parsec muxed CCS54C3IMKY5Q245BZYQ3ZQHFDRXI4AZ23BSBXQTJOQVCCEMWE7BDORO 4021
parsec decode WCS54C3IMKY5Q245BZYQ3ZQHFDRXI4AZ23BSBXQTJOQVCCEMWE7BCAAAAAAAAAAPWWWJM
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
- **Enforced on-chain:** `ML-DSA-44/65/87` guardian verification (`CAP-87`), `W...` muxed sub-account waterfall partitioning (`CAP-84`), `CAP-71` delegated agent policies with independent per-delegate USD limits, `SEP-40` median/staleness/divergence USD caps, monotonic MPP voucher settlement (USD cap checked when funds are locked; a guardian freeze opens a `wait_ledgers` window in which the recipient can still settle), reconciler-only `reconcile_direct_muxed_deposit`, and `CAP-85` 14-day timelocked upgrades vs 1-block emergency lockdown.
- **Not enforced by contracts:** Stellar's outer transaction envelope still requires a classical Ed25519 `G...` fee-payer signature at Stage 1; post-quantum verification occurs inside Soroban `__check_auth` and contract entry points. The Testnet relay in `apps/api` uses a Testnet-only sponsor account (`PARSEC_FEE_PAYER_SECRET`) for walletless demonstrations. This codebase is an unaudited hackathon implementation.

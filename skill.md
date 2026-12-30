# Parsec Agent Playbook

Parsec is the spending limit and the stop button for AI agents on Stellar. This playbook shows an autonomous agent or treasury client how to use Parsec on Stellar Testnet (protocol 30). Every step uses a real endpoint, MCP tool, or CLI command from this repository. Contract IDs come from `deployments/testnet.json` and are also served by `GET /.well-known/parsec.json`.

Scope: Stellar Testnet only, no external audit yet. Simulation steps never submit a transaction. Mutating API routes relay through a Testnet-only sponsor account. The payment channel is a Stellar-native HTTP 402 voucher channel inspired by MPP; it is not wire-compatible with `@stellar/mpp`.

Development timeline: the Testnet account behind Parsec was [opened on 21 December 2026](https://stellar.expert/explorer/testnet/tx/b1e4fe6b10073fac59cdef4dac03c8ddf75bc3a5a156a55e34814c18e5332698) and sent [its first contract code on 22 December](https://stellar.expert/explorer/testnet/tx/b9f6531b22e5f05df6e615f815f587c8a994e5de764c25960fd05133786d4141). I worked locally until that evening, so the first commit is large; every step after it is in the history.

Examples below use the origin `http://127.0.0.1:8787` (a local `pnpm build` API). A copy served by a running API at `GET /skill.md` already points every example at that API's own origin. The live deployment runs at `https://parsec-treasury.onrender.com`, and the read-only Telegram bot is [`@parsec_treasury_bot`](https://t.me/parsec_treasury_bot) (`/fleet`, `/check <amount>`, `/stats`, `/proofs` as HTML cards with inline buttons). Its Mini App opens Mission Control at `/?tg=1` with deep links `?tab=vault|redteam|qday|deploy|mpp|proofs` and `?view=stats`; `GET /api/telegram/status` returns the `menuButtonUrl`.

## 0. Discover the deployment in one call

```bash
curl -s http://127.0.0.1:8787/.well-known/parsec.json
```

The response holds `protocolVersion` (30), the live contract IDs (`priceGuard`, `fleetManager`, `channel`, `vaults[]`), WASM hashes, MPP pricing (`rateStroopsPerToken` = `10000`), the MCP tool catalog with input schemas, the CLI command list, and every endpoint URL. The CLI equivalent is `parsec discover http://127.0.0.1:8787`.

## 1. Connect over MCP

Both transports expose the same 11 tools from the shared catalog in `@parsec/sdk`. Only `parsec_execute_agent_spend` can submit a transaction (`readOnlyHint: false`).

### 1a. Live remote HTTP MCP (no clone, no build)

`POST <origin>/mcp` is a stateless Streamable HTTP MCP endpoint (JSON-RPC 2.0: `initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`). Test it with one line:

```bash
curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Call a tool:

```bash
curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"parsec_decode_muxed_address","arguments":{"wAddress":"WD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4KAAAAAAAAAAPWVMCI"}}}'
```

Generic HTTP MCP client configuration:

```json
{ "mcpServers": { "parsec": { "type": "http", "url": "http://127.0.0.1:8787/mcp" } } }
```

Errors follow JSON-RPC 2.0: `-32700` malformed JSON, `-32600` invalid request, `-32601` unknown method, `-32602` unknown tool or arguments outside the catalog bounds. A tool that fails while running returns `isError: true` with a one-line reason. `GET /mcp` returns the capabilities and tool catalog.

### 1b. Local stdio MCP

One command, nothing to clone or build. Register it in your MCP client configuration. With `PARSEC_VAULT_ID` and `PARSEC_AGENT_SECRET` of a vault you made on the live page, three more tools appear: `parsec_wallet` shows your limits, `parsec_buy` pays an x402 resource from that vault, and `parsec_hire_helper` gives another agent a share of your own budget:

```json
{
  "mcpServers": {
    "parsec": {
      "command": "npx",
      "args": ["-y", "https://parsec-treasury.onrender.com/parsec-mcp.tgz"],
      "env": { "PARSEC_API_URL": "https://parsec-treasury.onrender.com", "PARSEC_VAULT_ID": "C...", "PARSEC_AGENT_SECRET": "S..." }
    }
  }
}
```

No vault yet? `npx -y https://parsec-treasury.onrender.com/parsec.tgz try --keep ./my-wallet` opens one on Testnet in about 40 seconds and writes this block, filled in, to `my-wallet/parsec-agent.json`. The key that stops it goes to `my-wallet/parsec-owner.json`; leave that file to the human.

Call `parsec_network_status` first. Continue only when it reports `protocolVersion: 30` and `fleetLockdownActive: false`. During a fleet lockdown every agent entry point fails with `LockdownError::FleetEmergencyLockdown (#100)`.

| Tool | Inputs | Purpose |
|---|---|---|
| `parsec_network_status` | none | Ledger, contract IDs, fleet lockdown state |
| `parsec_check_price_guard` | `assetSymbol` (default `XLM`) | Live SEP-40 median price; `USDC` adds `depegHealthy` |
| `parsec_create_muxed_address` | `contractId`, `muxedId` | Encode a CAP-84 `W...` sub-account |
| `parsec_decode_muxed_address` | `wAddress` | Decode `W...` into base `C...`, `u64` ID, and target vault |
| `parsec_simulate_spend` | `amountXlm`, `recipient?` | Simulate `agent_spend` against `AgentPolicy` and the USD cap |
| `parsec_execute_agent_spend` | `amountXlm` (0.001 to 50), `recipient?` | Live on-chain `agent_spend`: submitted with a `txHash` when the guard allows it, otherwise `executed: false` with the exact on-chain error and nothing submitted |
| `parsec_simulate_agent_spend` | `attack?` | Run a red-team preset |
| `parsec_stream_mpp_call` | `prompt`, `maxUsd`, `maxTokens?` | Pay an HTTP 402 MPP stream under a USD cap |
| `parsec_verify_p30_auth` | none | Re-verify the `CustomAccount::__check_auth` proof live |
| `parsec_fleet_status` | none | Fleet status and vault list |
| `parsec_prepaid_shop_status` | `channelId` | What a prepaid channel to a shop holds, and what the shop has collected |

## 2. Check prices before any spend

```bash
parsec price --asset XLM
parsec price --asset USDC
```

Treat USDC as healthy only inside `$0.98` to `$1.02` (`depegHealthy: true` in `GET /api/state` under `usdcPriceGuard`). If the price guard cannot reach quorum it returns `GuardError::InsufficientQuorum (#4)`, and no USD-capped action can proceed.

## 3. Simulate a spend before submitting it

The live Vault Alpha policy is guardian-signed: `$1.00` per transaction, `$5.00` per rolling 24 hours, and one independent merchant account is the only allowlisted recipient. A stolen agent key is worth at most that limit plus the leak reward, if the owner set one aside. Simulate first:

```bash
curl -s -X POST http://127.0.0.1:8787/api/demo/simulate-spend \
  -H 'content-type: application/json' -d '{"amountXlm": 2}'
```

- `allowed: true` returns the exact on-chain `usdE7` that `agent_spend` would charge against the cap.
- `allowed: false` returns the decoded contract error, for example `TreasuryError::PerTxCapExceeded (#13)` for `20 XLM`, or `TreasuryError::RecipientNotAllowlisted (#10)` for an unlisted recipient.
- `amountXlm` must be a number in `(0, 1000000]`; anything else returns HTTP 400.

Submit a real spend only after the simulation returns `allowed: true`.

## 3b. Run the live agent loop on-chain

`POST /api/demo/agent-spend` (MCP tool `parsec_execute_agent_spend`) closes the loop on Testnet. It simulates `VaultAlpha.agent_spend` first; only a spend the guard allows is submitted.

```bash
# Within the $1 per-tx cap: submitted, returns executed true and a SUCCESS txHash
curl -s -X POST http://127.0.0.1:8787/api/demo/agent-spend -H 'content-type: application/json' -d '{"amountXlm": 0.05}'
# Over the cap: blocked on-chain with #13 PerTxCapExceeded, nothing submitted
curl -s -X POST http://127.0.0.1:8787/api/demo/agent-spend -H 'content-type: application/json' -d '{"amountXlm": 20}'
```

- Executed: `{ executed: true, allowed: true, txHash, explorerUrl, usdE7, estimatedUsd, amountXlm }`.
- Blocked: HTTP 200 with `{ executed: false, allowed: false, errorCode, errorName, diagnostic, txHash: null }` and a signed webhook alert (`source: "agent-spend"`).
- `amountXlm` must be in `[0.001, 50]` (HTTP 400 otherwise). Submitting needs the registered agent key on the API (`PARSEC_FEE_PAYER_SECRET`); without it an allowed spend returns HTTP 503, while a blocked spend still reports its on-chain error.
- Each executed spend counts against the `$5.00` daily cap, after which the guard blocks with `#14 DailyCapExceeded`.
- Shared-demo refill: when Vault Alpha's live `AgentHot` is below 1 XLM (or the guard reports `#15 InsufficientBucketBalance`), the API first submits a sponsor `deposit_muxed` of 10 XLM (+1 XLM `AgentHot`, +7 `ColdPq`, +2 reserve) and returns it as `topUp`. Every other block (caps, allowlist, cooldown `#11`, lockdown `#100`) is returned unchanged and nothing is submitted.

## 4. Pay an HTTP 402 MPP stream (`@parsec/cli`)

```bash
parsec pay http://127.0.0.1:8787/api/mpp/inference --max-usd 0.50 --max-tokens 12 --settle
```

1. `POST /api/mpp/inference` answers `402 Payment Required` with a `WWW-Authenticate: Stellar-MPP method="stellar", ...` challenge and an `estimatedUsd` priced from the live Reflector XLM/USD median. Sending one voucher as `Authorization: Stellar-Voucher <base64 JSON {channelId, cumulativeStroops, seq, sigHex}>` returns the tokens it pays for after the server verifies the Ed25519 signature against the channel's on-chain key (a forged signature gets `401`, a replayed or over-deposit voucher `402`). A hosted language model writes the text. When it is unavailable the answer is a fixed text and `source` says so.
2. The CLI refuses to pay when `estimatedUsd` is missing or above `--max-usd`.
3. The CLI reads `GET /api/mpp/session`, signs one Ed25519 voucher per token itself (with an ephemeral session key it registers through `POST /api/mpp/session`, unless `--signer-seed` or `PARSEC_MPP_SIGNER_SEED_HEX` is set), and sends them to `POST /api/mpp/stream`. Each voucher covers the cumulative amount and a strictly increasing sequence number, at 10,000 stroops per token and 0 gas per token. The server verifies every signature against that session key (or the channel's on-chain commitment key) before it streams that token. When neither key matches, the CLI falls back to the legacy server-signed `GET /api/mpp/stream` and says so in `signerNote`.
4. With `--settle`, the final voucher goes to `POST /api/mpp/settle`, which runs `settle_voucher` on `parsec-channel` and then `reconcile_direct_muxed_deposit`, so the delta lands in the 70/20/10 buckets of `W... #4021` on Vault Alpha.
5. Shared-demo channel refill: when the active demo channel (`#1`) has less than 1 XLM left (`deposit - settled`) or cannot cover the voucher, the API first submits a sponsor `parsec-channel.top_up` of up to 5 XLM, sized to stay under the channel's USD cap, and returns it as `channelTopUp`. A voucher that exceeds the deposit by more than one refill, a channel that is not `Open`, or a channel at its USD cap answers HTTP 409 with a `code` (`VoucherExceedsRefill`, `ChannelNotOpen`, `UsdCapReached`, `SponsorNotFunder`, `TopUpFailed`) and an actionable `error`.

Without `--settle` the stream runs and nothing is submitted on-chain.

## 5. Verify a CAP-84 `W...` deposit address before funding it

```bash
parsec muxed CD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4LCHI 4021
parsec decode WD3YOOBTLFJINXCEBS6ASXGLGCU4HTQ7GF3SBT6C5W4E26S26QD4KAAAAAAAAAAPWVMCI
```

Check that the decoded base contract is one of the vaults listed in `/.well-known/parsec.json`. A `W...` address with a bad checksum or length fails to decode, and a valid address on an external contract reports `isKnownVault: false`. Sub-account IDs are unsigned 64-bit integers from `0` to `18446744073709551615`.

A deposit to a vault `W...` address is split by `parsec_types::SplitRule`: 70% `ColdPq`, 20% Time-Locked Reserve (`Bucket::TaxReserve`, wire field `tax_reserve`), 10% `AgentHot`, with the rounding remainder in `AgentHot`. For `10 XLM` that is `7.0000000`, `2.0000000` and `1.0000000` XLM.

The buckets are vault-wide: `BucketBalance(Bucket, Address)` is shared by every `W...` sub-account of a vault, while `SubAccountTotal(muxed_id, token)` tracks the cumulative deposits of each sub-account ID for attribution. Sub-accounts attribute deposits without per-customer contracts; they do not isolate one tenant's buckets from another's.

## 6. Re-verify the Protocol 30 custom-account proof

```bash
curl -s -X POST http://127.0.0.1:8787/api/demo/verify-p30-auth
```

The endpoint confirms transaction `d9dde301f9f76ab0cea8e4ef48a5cbf4ca0a786ff692fb2a8a0f6e37712411fa` is `SUCCESS` (Soroban RPC, then Horizon as fallback), checks that Vault Alpha's guardian commitment is ML-DSA-65 and matches the pinned vault custody commitment (`vaultGuardianPkHashHex`) in `deployments/testnet.json`, and simulates the same `XLM SAC.approve` call in recording mode (fails with `host.0.storage.try_borrow_mut` until the RPC includes [stellar/rs-soroban-env#1783](https://github.com/stellar/rs-soroban-env/pull/1783), then succeeds). The fresh enforcing-mode ML-DSA-65 `SorobanAuthorizationEntry` simulation needs the vault custody guardian, which is offline by design: where `PARSEC_VAULT_GUARDIAN_SEED_HEX` is set locally it runs (`liveEnforcingSimulation: "SUCCESS"`); on the hosted API and in fresh clones it is `"SKIPPED"`, not `"FAILED"`. `liveRpcVerified: true` means the tx is `SUCCESS`, the guardian matches, and either the enforcing simulation passed or (when skipped) recording mode gave one of those two results. Nothing is submitted and 0 XLM is spent.

The control experiments are in `deployments/p30-bug-controls.json` (`node scripts/prove-p30-bug-controls.mjs`): the same call recorded against a normal `Wasm` treasury succeeds, and the `ExternalRef` vault itself records `deposit_muxed` and `get_state` fine, so the bug needs an `ExternalRef` contract authorizing itself as a CustomAccount.

## 6b. Pay x402 resources from a vault

An agent whose policy has `key_signs` signs `XLM_SAC.transfer(vault, to, amount)` for the vault exactly like an ordinary account: give a stock `@x402/stellar` client `{ ...createEd25519Signer(secret, "stellar:testnet"), address: vaultId }`, and any facilitator settles the payment. `buyWithVault` in `@parsec/sdk` does the same without the package. A CAP-71 delegate can authorize the same call with a `SOROBAN_CREDENTIALS_ADDRESS_WITH_DELEGATES` entry (vault signature `scvVoid`, delegate signs the shared payload) and simulate in enforcing mode. `ParsecTreasury::__check_auth` accepts it only on a guardian-registered token, with `from = vault`, an allowlisted `to` and an amount inside the delegate's per-tx, daily and cooldown limits, and it debits `AgentHot` itself (`#15` when short). Live example: Proof #13 `345e8ba13ad18e430e2409a79544809d8676bf181eda943d6a34fc4775bee9d3` (0.05 XLM, `AgentHot` 29,800,000 -> 29,300,000 stroops).

x402 v2 (`exact`, `stellar:testnet`) uses this call. `buyWithVault` pays from any Parsec vault, fleet vaults included. For the published `@x402/stellar` client the vault has to be a normal `Wasm` executable, because that client simulates in recording mode and `ExternalRef` vaults hit the Protocol 30 host bug in section 6. Proof #14 `ca31bbced3d1202f980d35c54f8c38dca5c8feb3025f837c15674d48d8a402e2` is a payment to `POST /api/x402/agent-service` settled by the unchanged `@x402/stellar` facilitator; the public facilitator of x402.org settled another. `scripts/prove-x402-agent.mjs --dry-run` runs the whole flow without submitting.

```bash
curl -s -i -X POST http://127.0.0.1:8787/api/x402/agent-service -H 'content-type: application/json' -d '{"units":1}'
```

The answer is `402` with the requirements in the `PAYMENT-REQUIRED` header. Sign them and repeat the request with `PAYMENT-SIGNATURE`. A payment the vault refuses comes back as `402` with `contractError`, for example `#13` for 400 units (20 XLM). `@stellar/mpp` 0.7.1 accepts only keypair payers, so a vault cannot pay MPP servers.

## 6c. Shared demo Q-Day lockdown limits

`POST /api/qday/lockdown` with `{ "useDemoGuardian": true }` is guarded for the shared demo: while the fleet is already locked it answers HTTP 409 `{ "code": "FleetAlreadyLocked", "restoreAt": ... }` and leaves the pending auto-restore time unchanged, and for 30 seconds after any restore (`PARSEC_DEMO_LOCKDOWN_COOLDOWN_MS`) it answers HTTP 429 `{ "code": "LockdownCooldownActive", "retryAfterSecs": ... }` with a `Retry-After` header. `GET /api/demo/qday-auto-restore` reports `restoreAt`, `cooldownActive` and `cooldownUntil`. Caller-signed lockdowns are not subject to the cooldown.

## 6d. Share a budget, hand in a leaked key, use a stop card

**Hire a helper.** An agent can give another key part of its own budget without asking its owner: `set_helper(agent, policy)` on the vault, `setHelper` in `@parsec/sdk`, or the MCP tool `parsec_hire_helper` (`perPaymentUsd`, `perDayUsd`, `hours`). The helper can never do more than the agent that hired it, each of its payments counts against both limits, and it ends when the agent is revoked, reported or stopped. A helper cannot hire.

**Hand in a leaked key.** If you find the secret of an agent key, sign the bytes of `buildLeakReportMessage({ networkPassphrase, contractId, finder })` with it and send `{ vaultId, agent, finder, signatureHex }` to `POST /api/leaked-keys`. The key never pays again and `finder` receives the reward the owner set aside. `GET /api/leaked-keys/{vaultId}/{agent}` tells you the reward first; a person can do the same at `/?view=found`. `GET /api/open-key` serves a key to try this with.

**Stop cards.** `POST /api/stop-cards/<owner>/stop` with `{ "secretHex": "<secret on the card>" }` stops everything the card was made for. It can do nothing else, and only the owner can open again, with a new card. Your own contract can ask the same `parsec-stop-card` contract before it pays; `examples/drip` does it in a few lines.

## 7. Export the audit trail

```bash
curl -s http://127.0.0.1:8787/api/audit-log
curl -s -o parsec-audit-log.csv http://127.0.0.1:8787/api/audit-log.csv
```

The log combines the 27 recorded deployment proofs, every relayed transaction and simulation in the current API session, and a best-effort Soroban RPC `getEvents` query for Vault Alpha and Fleet Manager. RPC keeps about 7 days of events; outside that window `rpcEvents.status` is `unavailable` and the proofs stay verifiable on Horizon and stellar.expert.

## 8. Subscribe to signed policy and kill-switch alerts

Every blocked spend simulation, blocked live agent spend, blocked red-team attack, and fleet lockdown or restore emits a webhook event signed with HMAC-SHA256. The header `X-Parsec-Signature-256` carries `sha256=<hex>` over the exact bytes of `payloadJson`.

```bash
curl -s -X POST http://127.0.0.1:8787/api/webhooks/test
curl -s http://127.0.0.1:8787/api/webhooks/events
curl -s -X POST http://127.0.0.1:8787/api/webhooks/verify -H 'content-type: application/json' \
  -d '{"payloadJson":"<payloadJson from the event>","signatureHeader":"sha256=<hex>"}'
```

| `eventType` | Trigger |
|---|---|
| `policy.cap_exceeded` | `#13` per-tx or `#14` daily USD cap |
| `policy.recipient_not_allowlisted` | `#10` recipient outside `AgentPolicy.allowlist` |
| `oracle.guard_tripped` | `GuardError` from the price guard (for example `#4`) |
| `fleet.lockdown_blocked` | `#100` while the fleet runs the lockdown image |
| `fleet.lockdown_activated` / `fleet.restored` | ML-DSA-65 guardian lockdown or restore transaction |

Verify against `payloadJson` byte for byte; never re-serialize it first. The signing key comes from `PARSEC_WEBHOOK_SECRET` (at least 32 characters) or is generated per API process; only its fingerprint is published.

## Error codes an agent should handle

| Code | Meaning | Action |
|---|---|---|
| `TreasuryError::RecipientNotAllowlisted (#10)` | Recipient is not in `AgentPolicy.allowlist` | Do not retry; ask the guardian |
| `TreasuryError::PerTxCapExceeded (#13)` | Spend is above the per-transaction USD cap | Do not split the payment to get around it; ask the guardian for a higher limit |
| `TreasuryError::FleetLockedDown (#24)` | The owner stopped every wallet, with the switch or a stop card | Stop; only the owner can go on |
| `TreasuryError::SharedCapExceeded (#30)` | The wallets that share a dollar cap have used it up together | Wait until older payments leave the 24 hours |
| `TreasuryError::BeyondOwnBudget (#32)` | A helper was to get more than the agent has itself | Give less |
| `GuardError::InsufficientQuorum (#4)` | No fresh oracle price | Wait and re-check prices |
| `LockdownError::FleetEmergencyLockdown (#100)` | Fleet runs the lockdown image | Stop; only ML-DSA guardian recovery works |
| HTTP 402 | Payment required | Pay with vouchers under your USD cap |
| HTTP 409 `FleetAlreadyLocked` | Demo lockdown requested while the fleet is locked | Wait for `restoreAt` or restore |
| HTTP 429 `LockdownCooldownActive` | Demo re-lock within the cooldown after a restore | Retry after `retryAfterSecs` |
| HTTP 429 | API rate limit | Back off and retry later |

## Verification status

`cargo test --workspace` runs 265 Rust tests and `pnpm test` runs 747 TypeScript tests (213 `@parsec/sdk`, 38 `@parsec/cli`, 26 `@parsec/mcp`, 376 `@parsec/api`, 89 `@parsec/web` component tests in jsdom, 5 for the circuit). `pnpm test:e2e` (26/26 checks) and `pnpm verify:live` (25/25 checks) run against the Testnet deployment and move no money; one of them sends a payment that the vault has to refuse.

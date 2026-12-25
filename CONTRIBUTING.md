# Contributing

How to build, run and test Parsec, and where each part lives.

## Prerequisites
- `rustc 1.100.1` with target `wasm32v1-none` (`rust-toolchain.toml` selects it)
- `stellar 30.1.0`
- `node v22.14.0` and `pnpm 10.28.0`

## Rust Contracts
Build first: the fleet tests load the built contracts. In a clone without them the tests build them once by themselves, which takes a few minutes longer.

```bash
stellar contract build
cargo fmt --all -- --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
```

## TypeScript Packages, API, Web & Recovery HTML
```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm test:e2e                        # node scripts/e2e-test.mjs: API on an ephemeral port, live Testnet; one check sends a payment the vault refuses (needs pnpm build)
```

## Live Stellar Testnet Deployment & Demo
```bash
pnpm deploy:testnet
node scripts/prove-custom-account-auth.mjs   # CAP-87 __check_auth proof (needs PARSEC_VAULT_GUARDIAN_SEED_HEX in the local .env)
node scripts/prove-p30-bug-controls.mjs      # P30 recording-mode control experiments -> deployments/p30-bug-controls.json
node scripts/prove-x402-agent.mjs            # x402 payment and two refusals (--dry-run submits nothing)
node scripts/prove-fleet-freeze.mjs          # eight agents pay, one order stops them
node scripts/prove-kill-switch.mjs           # one signature, two wallets and an OpenZeppelin account
node scripts/prove-stop-card.mjs             # stop card: two wallets, an OpenZeppelin account, examples/drip
node scripts/prove-budgets.mjs               # shared cap, helper, leaked key
node scripts/prove-outside-sellers.mjs       # test USDC to an outside x402 seller
node scripts/prove-hidden-limits.mjs         # a payee shown with a zero-knowledge proof
node scripts/prove-alarm-drill.mjs           # the alarm, on the contract for drills
node scripts/prove-usd-policy.mjs            # dollar limits on an OpenZeppelin account, with a swap
node scripts/prove-three-wallets.mjs         # three wallets in one transaction
node scripts/update-docs.mjs                 # writes the tables of docs/TECHNICAL.md
pnpm demo
```

## Live Verification (Stellar Testnet)
```bash
node scripts/smoke-test.mjs          # set PARSEC_API_PORT=8799 to keep 8787 free
pnpm verify:live                    # node scripts/verify-all.mjs, read-only, exit 0 only on 100% PASS
pnpm demo:mcp                        # real MCP client over stdio against a temporary API
pnpm heartbeat                       # node scripts/run-live-heartbeat.mjs --runs 15: read-only live guard runs -> deployments/live-runs.json (needs pnpm build)
node scripts/check-hygiene.mjs       # secrets, local paths, TODOs, non-English letters, em/en dashes, zero-CDN recovery HTML
```

## Live Stats and Snapshots (running API)
```bash
curl -s http://127.0.0.1:8787/api/stats                 # live counters + sha256 of the canonical payload
curl -s -X POST http://127.0.0.1:8787/api/stats/check   # one live guard check, appended to the session history
curl -s http://127.0.0.1:8787/api/snapshot              # freeze stats, returns sha256 and /?view=stats&snapshot=<sha256>
```

## Telegram Bot (running API, optional)
```bash
# Dry-run without PARSEC_TELEGRAM_BOT_TOKEN: the reply is returned in the JSON response.
# With PARSEC_TELEGRAM_WEBHOOK_SECRET set, add -H 'X-Telegram-Bot-Api-Secret-Token: <secret>'.
curl -s -X POST http://127.0.0.1:8787/api/telegram/webhook -H 'content-type: application/json' -d '{"update_id":1,"message":{"message_id":1,"chat":{"id":1},"text":"/check 20"}}'
curl -s http://127.0.0.1:8787/api/telegram/status
```

## Remote MCP and Webhooks (running API)
```bash
curl -s -X POST http://127.0.0.1:8787/mcp -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
curl -s -X POST http://127.0.0.1:8787/api/webhooks/test
curl -s http://127.0.0.1:8787/api/webhooks/events
```

## Contract TTL Maintenance
```bash
pnpm extend:ttl -- --dry-run         # inspect live-until ledgers, estimated rent and sponsor balance only
pnpm extend:ttl                      # extend 114 instances + 12 WASM codes + 239 live data entries to >= 1,050,000 ledgers (~60 days), top sponsor up to >= 5,000 XLM
```

## Live Agent (running API, optional)
```bash
# Needs PARSEC_FEE_PAYER_SECRET and a language model (services/model or PARSEC_LLM_API_KEY). Allowed payments up to 0.2 XLM are submitted.
curl -s http://127.0.0.1:8787/api/agent
curl -s -X POST http://127.0.0.1:8787/api/agent/run -H 'content-type: application/json' -d '{"message":"Buy one API call from our supplier for 0.05 XLM."}'
# The agent pays 0.05 XLM through x402 for a payee report and answers from it
curl -s -X POST http://127.0.0.1:8787/api/agent/run -H 'content-type: application/json' -d '{"message":"Check GAD7VBYT4WZ75HDBRNSFT2PL2XZACWYWVOYT4NN2ATKSSWP5SPMHFQMP before we pay it. Is it safe?"}'
```

## Expected Results

| Command | Result |
| --- | --- |
| `cargo fmt --all -- --check` | no diff |
| `cargo clippy --workspace --all-targets -- -D warnings` | 0 warnings |
| `cargo test --workspace` | 254 passed |
| `stellar contract build` | 12 contracts and the drip example in `target/wasm32v1-none/release/` |
| `pnpm typecheck` | 0 errors |
| `pnpm test` | 688 passed (sdk 207, cli 31, mcp 25, api 343, web 77, circuits 5) |
| `pnpm test:e2e` | 25/25, built API on an ephemeral port against live Testnet; the one payment it sends is refused by the vault |
| `pnpm verify:live` | 25/25, read-only, 0 XLM; exit 0 only when every check passes |
| `pnpm heartbeat` | 15 read-only runs appended to `deployments/live-runs.json` |
| `node scripts/check-hygiene.mjs` | 0 secrets, 0 local paths, zero-CDN recovery page |
| `node scripts/prove-x402-agent.mjs --dry-run` | builds and simulates the payment and both refusals, submits nothing |
| `pnpm deploy:testnet` | new contracts, 101 fleet vaults, proofs written to `deployments/testnet.json` |

## Where Things Are

| Path | What it holds |
| --- | --- |
| `contracts/parsec-treasury` | the vault: `__check_auth` (ML-DSA guardian, the agent's own key or a CAP-71 delegate), 70/20/10 buckets, agent policy |
| `contracts/parsec-fleet-manager` | CAP-85 owner of the shared executable: deploy, lockdown, restore, timelocked upgrade |
| `contracts/parsec-lockdown-wasm` | the frozen image every vault runs during a lockdown |
| `contracts/parsec-price-guard`, `parsec-redstone-adapter`, `parsec-chainlink-adapter` | the price behind every USD cap: three sources, two have to agree |
| `contracts/parsec-hidden-limits`, `circuits` | payees and limits that stay off the ledger, and the circuit that proves them |
| `contracts/parsec-usd-policy` | dollar limits and swaps for OpenZeppelin accounts |
| `contracts/parsec-channel` | MPP payment channel settled with one voucher |
| `contracts/parsec-kill-switch` | one signature stops every wallet of an owner; holds their shared 24-hour cap |
| `contracts/parsec-stop-card` | the stop on paper and the signature alarm, one contract for everybody, without an administrator |
| `contracts/parsec-batch` | opens a switch and a wallet with its rules and money in one transaction |
| `contracts/parsec-types` | errors, payloads and helpers shared by the contracts |
| `examples/drip` | a small contract of another kind that asks the stop card before it pays |
| `packages/sdk`, `packages/cli`, `packages/mcp` | `@parsec/sdk`, the `parsec` command and the MCP server |
| `apps/api` | Express API, x402 facilitator (`src/x402.ts`), live agent (`src/agent.ts`), remote MCP, static host |
| `apps/web` | React app; Plain and Technical copy in `src/copy.ts` |
| `services/model` | Cloudflare Worker that gives the API its language model |
| `recovery` | the offline signing page, one HTML file |
| `deployments/testnet.json` | source of truth for contract ids and proof transactions |

## Rules

- Never commit `.env` or a secret seed. The vault guardian seed stays offline; a hosted API may hold the fleet guardian seed only.
- Contract arithmetic is checked, and every rejection returns a named error code.
- Every path that moves the vault's own tokens must debit a bucket. The reserve opens only after `tax_unlock_timestamp`.
- Oracles, quorum and the channel token registry change only through ML-DSA guardian signatures.
- After a contract change: `stellar contract build`, `cargo test --workspace`, `node scripts/build-contracts.mjs`, `pnpm deploy:testnet`, the `prove-*` scripts one after the other, `pnpm extend:ttl`, then update the ids in the documents.
- Keep the build order in `pnpm build`: SDK first, the recovery page last.
- Run live tests that submit transactions one at a time; they share the sponsor's sequence number.
- ASCII punctuation only in code and documents.

More detail: `ARCHITECTURE.md`, `SECURITY.md`, `AUDIT_REPORT.md`, `DIFFICULTIES.md`.

## Licence

The code of this repository is MIT. The zero-knowledge part uses `snarkjs` and `circomlib`, which are GPL-3.0. They are dependencies that `pnpm install` fetches; no file of theirs is in this repository. Whoever ships a build that contains the prover has to follow the GPL for that build.

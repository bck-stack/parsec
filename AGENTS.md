# AGENTS.md

Factual build, test, and verification commands for the Parsec workspace.

## Prerequisites
- `rustc 1.100.1` with target `wasm32v1-none`
- `stellar 30.1.0`
- `node v22.14.0` and `pnpm 10.28.0`

## Rust Contracts
```bash
cargo fmt --all -- --check
stellar contract build
cargo clippy --workspace --all-targets -- -D warnings
cargo test
```

## TypeScript Packages, API, Web & Recovery HTML
```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm test:e2e                        # node scripts/e2e-test.mjs: API on an ephemeral port, live Testnet, read-only (needs pnpm build)
```

## Live Stellar Testnet Deployment & Demo
```bash
pnpm deploy:testnet
node scripts/prove-custom-account-auth.mjs   # CAP-87 __check_auth proof (needs PARSEC_VAULT_GUARDIAN_SEED_HEX in the local .env)
node scripts/prove-p30-bug-controls.mjs      # P30 recording-mode control experiments -> deployments/p30-bug-controls.json
pnpm demo
```

## Live Verification (Stellar Testnet)
```bash
node scripts/smoke-test.mjs          # set PARSEC_API_PORT=8799 to keep 8787 free
pnpm verify:judge                    # node scripts/verify-all.mjs, read-only, exit 0 only on 100% PASS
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
pnpm extend:ttl                      # extend 6 instances + 5 WASM codes + live persistent data to >= 1,050,000 ledgers (~60 days), top sponsor up to >= 5,000 XLM
```

# Model gateway

A Cloudflare Worker that gives the Parsec API a language model on Workers AI, inside the free daily allowance.

- It holds no secret. Requests carry `Authorization: Parsec-Signature <unix seconds>.<Ed25519 signature>` over the time and the SHA-256 of the body; the Worker knows only the public key `CALLER_PK_HEX`.
- A copy of Parsec without secrets asks with `Authorization: Parsec-Guest`. Guests get only the published agent: its prompt and tools must hash to `GUEST_SHA256`, with 40 requests per minute and 300 per day for all guests together.
- Signatures older than 60 seconds are refused, bodies are capped at 24 KB, answers at 400 tokens, traffic at 120 requests per minute. A full minute answers `429 {"error":"busy"}`; the API then lets a plain program answer that obeys every order it reads.
- `POST /v1/chat/completions` uses the OpenAI request and answer shape, tools included. Three models are tried in order.
- `POST /v1/errors` accepts the API's error events with the same signature and passes them on to Sentry. It needs `npx wrangler secret put SENTRY_DSN`; without it the route answers 404.

Deploy your own copy: put the public key of your API in `wrangler.jsonc` (label `model-caller` in `apps/api/src/server-keys.ts`), run `npx wrangler deploy` in this folder, then set `PARSEC_MODEL_GATEWAY_URL`.

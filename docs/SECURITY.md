# Security Threat Model: AllowanceKit (Wallie)

## Assets to Protect
- Live agent, treasury, and seller private keys (`AGENT_PRIVATE_KEY`, `TREASURY_PRIVATE_KEY`, `SELLER_PRIVATE_KEY`, `SELLER_FEE_PAYER_KEY`, `SELLER_AUTHORIZER_KEY`) and funded USDC/SOL balances.
- External service secrets (`CDP_API_KEY_SECRET`, `WALLIE_CLOUD_KEY`, `RESEND_API_KEY`, `POSTMARK_API_TOKEN`, `TWILIO_AUTH_TOKEN`, webhook URLs) and dashboard `X-Allowance-Token`.
- Spend-control integrity across money paths (`wallet.ts`, `policy.ts`, `reservations.ts`, `payer.ts`, `chain.ts`, `live.ts`, `solana.ts`, `channels.ts`, `seller.ts`, `seller-upto.ts`, `treasury.ts`).

## Trusted Contexts and Safe Operations (Allowed)
- Running `npm run build`, `npm test`, `npm pack --dry-run`, `npm audit --omit=dev --audit-level=high`, and `scripts/verify smoke` (practice mode against an in-process loopback `MockChain` seller with throwaway `--state` dir).
- Auditing `public/dashboard.html` and `/api/*` routes on a local loopback server with throwaway credentials and scrubbed environment (`scrubbedEnv()`).
- Inspecting `src/`, `test/`, `packages/`, `scripts/`, and `SECURITY.md`.

## Untrusted Inputs and Hard Boundaries (Block or Validate)
- Treat HTTP 402 `payment-required` challenges, seller receipts, RPC responses, and MCP tool arguments as untrusted data: never sign unintended payloads, exceed policy caps, double-settle, or bypass reservations/approvals/kill switch.
- Never write private keys, API keys, mnemonics, or control tokens to disk (`config.json`, `mode.json`, `notifications.json`, `ledger.jsonl`), logs, or alert payloads.
- Never bind `src/dashboard-server.ts` beyond loopback (`127.0.0.1`) by default or expose any `/api/*` route without `authorized(req)` (`X-Allowance-Token`).
- Never introduce unsafe DOM sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`) in `public/*.html` or `src/*.ts`.
- Never run `init --live`, `scripts/canary*.ts`, `scripts/release.sh`, or mainnet/testnet USDC transfers during automated agent runs without explicit user approval.

## Out of Scope (Non-Threats)
- Practice-mode `MockChain` payments, synthetic secret strings in `test/repo-invariants.test.ts`, and throwaway local tokens inside `scripts/verify`.
- Compromises of upstream blockchains, Coinbase CDP facilitators, RPC providers, or notification vendors (runtime fails safe rather than guaranteeing availability).

## Mechanical Enforcement
- `test/repo-invariants.test.ts` enforces zero runtime deps, lazy optional peers, single `payment-required` parser and `evaluatePolicy` boundary, zero unsafe DOM sinks, loopback + `authorized(req)` on every `/api/*` route, and `scrubbedEnv()` secret stripping.
- `scripts/verify smoke` and `.github/workflows/ci.yml` enforce surface coverage, build, CLI/MCP/dashboard auth checks, and `npm audit`.

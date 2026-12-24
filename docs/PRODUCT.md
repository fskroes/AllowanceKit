# Product: AllowanceKit (Wallie)

## Purpose and User
- Buyer-side spend-control runtime for AI agents paying x402 APIs (npm `allowance-kit`, wrapper packages `wallie` and `wallie-mcp`, GitHub `fskroes/AllowanceKit`, local folder `wallet_pay`).
- Lets a human fund an agent once and enforce hard policy rails: budgets, per-call caps, velocity circuit breakers, host allowlists, human approvals, instant kill switch, payment channels (`upto`), per-agent sub-wallets, and an append-only audit ledger.

## Core Invariants
- **Zero runtime dependencies**: Root `package.json` keeps zero `dependencies`; optional chain/MCP SDKs live in `peerDependencies` marked `optional: true` and are lazy-imported via `await import()`, never statically value-imported in `src/*.ts`.
- **Single challenge and policy path**: Only `src/payer.ts` parses `payment-required` headers (`parsePaymentChallenge`); only `src/policy.ts` and `src/wallet.ts` evaluate policy rails (`evaluatePolicy`).
- **Fail-safe money controls**: Every policy rule carries a plain-English label in `RULE_LABELS`; x402 v1/v2 wire helpers stay exported from `src/types.ts`; version strings stay aligned across root, `packages/wallie`, `packages/wallie-mcp`, `server.json`, and `SECURITY.md`.
- **Safe local UI**: `public/dashboard.html` and `src/*.ts` use zero unsafe DOM sinks (`innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`); `src/dashboard-server.ts` binds loopback (`127.0.0.1`) by default and gates every `/api/*` route on `authorized(req)`.

## Explicit Non-Goals
- No custody of private keys in config/state files; keys live strictly in environment variables.
- No hosted cloud control plane in this package (hosted alerting/multi-agent cloud lives in `wallie-cloud`).

## Terminology Pointer
- Vulnerability reporting and in-scope money paths: `SECURITY.md`.
- CLI commands, MCP tools, and package exports: `README.md`, `packages/wallie-mcp/README.md`, `package.json`.

## Measurable Outcomes
- `npm run build`, `npm test` (including `test/repo-invariants.test.ts` and `test/verify.test.ts`), `npm pack --dry-run`, and `scripts/verify smoke` stay green.

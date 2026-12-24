# Design: AllowanceKit (Wallie)

## System Shape and Boundaries
- **Core library (`src/`)**: `wallet.ts` orchestrates policy (`policy.ts`), reservations (`reservations.ts`), approvals (`approvals.ts`), audit ledger (`ledger.ts`), and attestation (`attestation*.ts`); `payer.ts` handles x402 challenge parsing and settlement; `chain.ts`, `live.ts`, `solana.ts`, `channels.ts`, `facilitator-cdp.ts`, and `treasury.ts` isolate chain transports; `seller*.ts` implements seller payment gates and `upto` channels.
- **Surfaces**: CLI (`src/cli.ts` -> `allowance`, `allowance-kit`), stdio MCP server (`src/mcp.ts`, `src/mcp-bin.ts` -> `allowance-mcp`), and loopback dashboard (`src/dashboard-server.ts` + `public/dashboard.html`).
- **Workspace wrappers (`packages/`)**: `packages/wallie` and `packages/wallie-mcp` re-export the core package with lockstep versions enforced by `test/repo-invariants.test.ts`.
- **Verification (`scripts/verify`, `scripts/verifylib/`)**: Discovers bins, CLI `switch (cmd)` cases, MCP `TOOL_DEFINITIONS`, and dashboard routes from source (`coverage.ts`), compiles `dist/`, runs practice-mode CLI/MCP/dashboard checks against a loopback `MockChain` seller, and audits `/` in headless Chrome.

## Intentional Simplicity
- Node 20.11+ / TypeScript ESM with zero runtime npm dependencies and native `node:test` suites.
- Plain JSON/JSONL state files (`mode.json`, `config.json`, `notifications.json`, `ledger.jsonl`) with atomic file locks (`lock.ts`, `state-file.ts`), safe to share in bug reports because keys never touch disk.
- Optional peer dependencies (`@modelcontextprotocol/sdk`, `@solana/kit`, `@solana-program/token`, `@x402/svm`, `viem`) loaded lazily only when invoked.

## Change Seams
- New CLI command, MCP tool, or dashboard route: implement in `src/cli.ts`, `src/mcp.ts`, or `src/dashboard-server.ts`, update `scripts/verifylib/coverage.ts` and `scripts/verifylib/main.ts`, and update READMEs if an MCP tool changed (`test/repo-invariants.test.ts` enforces README parity).
- New chain/x402 wire support: keep header parsing in `src/payer.ts`, wire helpers in `src/types.ts`, and policy evaluation in `src/wallet.ts`.
- Release/canary verification: `scripts/release.sh`, `scripts/verify-release.ts`, and `scripts/canary*.ts` stay human-gated.

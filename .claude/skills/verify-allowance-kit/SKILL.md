---
name: verify-allowance-kit
description: Build allowance-kit (Wallie) and check its CLI commands, local x402 payment and approval flow, MCP stdio server tools, and local dashboard UI and API routes with screenshots and logs as evidence. Use after any change, before saying done, before a merge, and when a bug report arrives (reproduce on main first).
---

# verify-allowance-kit

`scripts/verify` builds `allowance-kit`, exercises the compiled CLI in practice mode against a throwaway state folder and local mock x402 seller, drives `allowance-mcp` over stdio JSON-RPC, starts the local dashboard on a free port and audits its API routes and rendered UI in headless Chrome, and returns pass or fail with evidence. It is one command. Do not write a new verification script.

## Rule

Never say a change is done without a passing `scripts/verify smoke` run. Paste the last line of its output (the `"event": "summary"` line) in your report.

**What a PASS means today: every package bin, CLI command in `src/cli.ts`, MCP tool in `src/mcp.ts`, and dashboard route in `src/dashboard-server.ts` and `public/` is covered; `npm run build` succeeds and emits the CLI and MCP binaries; the CLI runs its practice-mode lifecycle (`init`, `topup`, `status`, `agents`, `policy`, `audit`, `channels`, `notify`, `doctor`, `pay`, `approvals`, `approve`, `deny`, `demo`) against a throwaway state directory and local mock seller; `allowance-mcp` lists all 5 tools and answers tool calls over stdio; the dashboard server enforces `X-Allowance-Token` on all 4 API routes and renders `/` in headless Chrome at desktop and phone width with zero console errors, zero failed local requests, and no horizontal overflow; and the git tree is unchanged.** It does not mean live Base or Solana on-chain USDC settlement, real facilitator endpoints, live Solana `upto` channel escrow/reclaim, or external webhook/email/SMS alerts succeed. Do not report a change as verified because of a PASS alone when the change is in something "What it does not check" lists; look at the evidence and say what you looked at.

## When

- After any change, before you say done.
- Before a merge. `self-merge.sh` runs it on the rebased head when `agent.selfMerge` is set.
- A bug report arrives: run it on `main` first and keep the failing summary. Then fix, then run it again.
- You add a bin, CLI command, MCP tool, or dashboard route: the `coverage` check fails until `scripts/verify` has a check for it. Add the check in the same diff.

## Commands

Run from the repo root (or your worktree).

    scripts/verify smoke                        # full run: coverage, build, cli, mcp, dashboard, tree
    scripts/verify smoke --only coverage,cli    # run selected layers only
    scripts/verify list                         # print the checks smoke runs
    scripts/verify coverage                     # source-level surface check only (no build, no server)
    scripts/verify cli                          # build and check the CLI commands and demo
    scripts/verify mcp                          # build and check the MCP stdio server
    scripts/verify dashboard                    # build and check dashboard API routes and UI

Smoke takes about 10 seconds with warm `node_modules` and installed Google Chrome. It requires Node 24+, `npm ci`, and local Chrome or Chromium. A fresh worktree has no `node_modules` until you run `worktree-bootstrap.sh` or `npm ci`.

Flags: `--out DIR` (empty, and outside every git repo; default is a new folder under the temp dir), `--url http://127.0.0.1:<port>` (use an already-running local dashboard; checks needing the managed token are reported as `skip`; non-local URLs are refused with exit 2).

## Read the output

- stdout is JSON lines. One `"event": "check"` line per check, then one `"event": "summary"` line. Exit code 0 means pass, 1 means a check failed, 2 means bad usage.
- A failed check has `problems`: each entry is one reason (an exit code, missing approval ID, MCP tool mismatch, HTTP status, console error, horizontal overflow, or uncovered surface).
- `artifacts` in the summary is the evidence folder: `build.log`, `cli.log`, `demo.log`, `mcp.log`, `dashboard.log`, `chrome.log`, `dashboard.desktop.png`, `dashboard.phone.png`, and `summary.json`. Open the screenshots and logs, not only the verdict.

## What it checks, and what it does not

It checks:

- `coverage`: every `bin` in `package.json`, every `switch (cmd)` case in `src/cli.ts`, every tool in `TOOL_DEFINITIONS` in `src/mcp.ts`, every `url === "/api/..."` route in `src/dashboard-server.ts`, and every `public/*.html` file (with comments stripped) has a check in `scripts/verifylib/coverage.ts`, and every covered entry still exists. Zero discovered surfaces fails.
- `build`: `npm run build` compiles `src/` to `dist/` and produces `dist/cli.js` and `dist/mcp-bin.js`.
- `cli help and version`, `cli lifecycle`, `cli pay and approvals`, `cli demo`: runs the compiled CLI against a throwaway `--state` directory and local mock x402 seller.
- `mcp stdio tools`: starts `dist/mcp-bin.js` over stdio JSON-RPC, checks `initialize`, `tools/list` against `COVERED_MCP_TOOLS`, and calls all 5 tools (`get_budget`, `list_channels`, `reclaim_channel`, `decide_approval`, `pay_fetch`).
- `dashboard start`, `dashboard /api/state`, `/api/kill`, `/api/channels`, `/api/approvals`, `dashboard page /`: starts the dashboard on a free local port, verifies 401 without `X-Allowance-Token`, verifies authenticated responses, and audits `/` in headless Chrome at 1280x800 and 390x844.
- `tree`: `git status --porcelain` matches the state before the run.

It does not check:

- Real money, mainnet or testnet USDC transfers, `init --live`, or on-chain Solana `upto` channel open/settle/reclaim: verify runs in practice mode with `AGENT_PRIVATE_KEY` scrubbed. `test/` unit tests and `scripts/canary*.ts` cover chain encoding and live-wallet logic.
- External notifications (Slack/Discord webhooks, Resend/Postmark email, Twilio SMS, ntfy push, Wallie Cloud ingest): notification keys are scrubbed and no external HTTP call is made.
- Live RPC endpoints or CDP facilitators: all payments settle against an in-process `MockChain` seller on `127.0.0.1`.
- npm publishing or package installation in a separate project: `npm pack --dry-run` in CI checks the tarball.

Verify never reads `.env` or `~/.allowance`. It passes only an allowlist of safe environment variables and strips `AGENT_PRIVATE_KEY`, `SELLER_PRIVATE_KEY`, `SOLANA_*`, `CDP_*`, `STRIPE_*`, `RESEND_*`, `POSTMARK_*`, `TWILIO_*`, `WALLIE_*`, `ANTHROPIC_*`, and any variable containing `SECRET`, `TOKEN`, `KEY`, `PASSWORD`, or `CREDENTIAL`. It stops the dashboard server, mock seller, MCP child, and Chrome on exit, SIGINT, SIGTERM, and SIGHUP, and deletes its throwaway state and Chrome profile folders.

`npm test` still runs the unit and verify gate tests (`test/verify.test.ts`). Verify does not replace it.

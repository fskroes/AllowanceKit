---
name: verify-allowance-kit
description: Run allowance-kit (build, CLI, MCP stdio tools, loopback dashboard API and UI in headless Chrome) on throwaway state with JSON checks, screenshots, and logs as evidence. Use after any change, before saying done, before a merge, and when a bug report arrives (reproduce on main first).
---

# verify-allowance-kit

`scripts/verify` checks surface coverage, compiles `dist/`, runs the compiled CLI, MCP stdio server, and loopback dashboard (plus headless Chrome UI checks) against a throwaway `--state` directory and local `MockChain` seller, and returns pass or fail with evidence. It is one command. Do not write a new verification script.

## Rule

Never say a change is done without a passing `scripts/verify smoke` run. Paste the last line of its output (the `"event": "summary"` line) in your report.

**What a PASS means today: every bin, CLI command, MCP tool, and dashboard route is covered, TypeScript builds cleanly, the CLI completes practice-mode lifecycle/pay/approval/demo flows, the MCP stdio server exposes and runs all covered tools, and the local dashboard enforces `X-Allowance-Token` on every `/api/*` route and renders `/` in headless Chrome at desktop and phone widths with zero console errors or phone overflow.** It does not mean real on-chain USDC/Solana transfers, live CDP facilitator settlement, or external alerts work. Do not report a change as verified from a PASS alone when it touches something listed under "It does not check"; inspect the evidence files and screenshots and say what you looked at.

## When

- After any change, before you say done.
- Before a merge. `self-merge.sh` runs it on the rebased head when `agent.selfMerge` is set.
- A bug report arrives: run it on `main` first and keep the failing summary. Then fix, then run it again.
- You add a bin, CLI command, MCP tool, or dashboard route: the `coverage` check fails until `scripts/verify` (`scripts/verifylib/coverage.ts` and `main.ts`) checks it. Add the check in the same diff.

## Commands

Run from the repo root (or your worktree).

    scripts/verify smoke                        # full run: coverage, build, cli, mcp, dashboard, tree
    scripts/verify smoke --only coverage,cli    # run selected layers only
    scripts/verify list                         # print the checks smoke runs
    scripts/verify coverage                     # source-level surface check only (no build, no server)
    scripts/verify cli                          # build and check CLI commands and demo
    scripts/verify mcp                          # build and check MCP stdio server
    scripts/verify dashboard                    # build and check dashboard API routes and UI

Smoke takes about 10 seconds with warm `node_modules` and local Chrome/Chromium. It requires Node 20.11+ (Node 24 in CI), `npm ci`, and Chrome/Chromium. A fresh worktree needs `worktree-bootstrap.sh` or `npm ci` first.

Flags: `--out DIR` (empty and outside every git repo; default is a new folder under the temp dir), `--url http://127.0.0.1:<port>` (use an already-running local dashboard; checks needing the managed token are reported as `skipped`; non-local URLs are refused with exit 2).

## Read the output

- stdout is JSON lines: one `"event": "check"` line per check, then one `"event": "summary"` line. Exit code 0 means pass, 1 means a check failed, 2 means bad usage.
- A failed check lists concrete `problems` (exit code, MCP tool mismatch, HTTP status, console error, horizontal overflow, or uncovered surface).
- `artifacts` in the summary points to the evidence folder (`build.log`, `cli.log`, `demo.log`, `mcp.log`, `dashboard.log`, `chrome.log`, `dashboard.desktop.png`, `dashboard.phone.png`, and `summary.json`). Open the screenshots and logs, not only the verdict.

## What it checks, and what it does not

It checks:

- `coverage`: every `bin` in `package.json`, every `switch (cmd)` case in `src/cli.ts`, every tool in `TOOL_DEFINITIONS` in `src/mcp.ts`, every `url === "/api/..."` route in `src/dashboard-server.ts`, and every `public/*.html` file has a check in `scripts/verifylib/coverage.ts`, and every covered entry still exists.
- `build`: `npm run build` compiles `src/` to `dist/` (`dist/cli.js`, `dist/mcp-bin.js`).
- `cli`: compiled CLI commands and demo against a throwaway `--state` directory and local `MockChain` seller.
- `mcp`: `dist/mcp-bin.js` over stdio JSON-RPC (`initialize`, `tools/list`, and all covered tools: `decide_approval`, `get_budget`, `list_channels`, `pay_fetch`, `reclaim_channel`, `report_outcome`).
- `dashboard`: free loopback port, 401 without `X-Allowance-Token`, authenticated `/api/*` routes, and `/` in headless Chrome at 1280x800 and 390x844.
- `tree`: `git status --porcelain` matches the state before the run.

It does not check:

- Real money, mainnet/testnet USDC transfers, `init --live`, or on-chain Solana `upto` channel operations (`test/` and `scripts/canary*.ts` cover chain encoding and live wallets).
- External notifications (Slack/Discord webhooks, Resend/Postmark email, Twilio SMS, ntfy, Wallie Cloud ingest): notification secrets are scrubbed and no external HTTP calls are made.
- Live RPC endpoints or Coinbase CDP facilitators (payments settle against an in-process loopback `MockChain` seller).
- npm publishing or installation in a separate project (`npm pack --dry-run` checks the tarball).

Verify never reads `.env` or `~/.allowance`. `scrubbedEnv()` strips wallet, facilitator, cloud, alert, and `*SECRET*`/`*TOKEN*`/`*KEY*`/`*PASSWORD*` variables, stops all spawned processes on exit/SIGINT/SIGTERM/SIGHUP, and cleans up throwaway state and Chrome profile folders.

`npm test` still runs all unit, invariant (`test/repo-invariants.test.ts`), and verify gate tests (`test/verify.test.ts`). Verify does not replace it.

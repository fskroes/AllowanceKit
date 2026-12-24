# Review Policy

## Risk Tiers

- `human-required`: any PR that touches a human-gated path, changes more than 400 lines (excluding lockfiles), changes more than 15 files, is a draft, comes from a fork, or targets a non-default branch. Never auto-approve or auto-merge.
- `low-risk`: touches zero human-gated paths, is non-draft, non-fork, targets `main`, stays within 400 lines and 15 files, has all required checks green, zero unresolved review threads, and a cold reviewer verdict of `PASS`.

## Human-gated paths

- `REVIEW.md`
- `SECURITY.md`
- `package.json`
- `packages/**/package.json`
- `src/wallet.ts`
- `src/policy.ts`
- `src/payer.ts`
- `src/chain.ts`
- `src/live.ts`
- `src/solana.ts`
- `src/channels.ts`
- `src/reservations.ts`
- `src/seller.ts`
- `src/seller-upto.ts`
- `src/treasury.ts`
- `src/dashboard-server.ts`
- `scripts/release.sh`
- `scripts/verify`
- `scripts/verifylib/**`
- `scripts/review_policy.py`
- `.claude/skills/verify-allowance-kit/**`
- `.github/workflows/**`

## Review Checklist

1. Bugs and edge cases: report `file:line`, what breaks, and the trigger input. Skip style nits.
2. Tests and verification: confirm behavior changes ship tests and `npm run build`, `npm test`, `npm pack --dry-run`, and `scripts/verify smoke` pass.
3. Repo invariants: enforce `docs/PRODUCT.md`, `docs/DESIGN.md`, `docs/SECURITY.md`, and `test/repo-invariants.test.ts` (zero runtime deps, lazy optional peers, single `payment-required` parser, zero unsafe DOM sinks, loopback + auth on `/api/*`, no secrets, no binaries, no new code comments or docstrings, no em dashes).
4. Output contract (max 400 words): start with `VERDICT: PASS` or `VERDICT: CHANGES_REQUESTED` and `RISK: low-risk` or `RISK: human-required`. High and medium findings block; low findings do not block.

## Steward Limits

- Cap autonomous fix cycles at 3 per PR and 2 repeats of the same failing check. When capped, add label `needs-human` and post the exact blocker.
- Auto-resolve automated reviewer threads after a verified fix commit. Reply with the commit SHA to human threads and let the human resolve them.
- Before pushing a fix commit, run `scripts/review_policy.py` on the fix delta. Abort push and add `needs-human` if the fix touches a human-gated path.

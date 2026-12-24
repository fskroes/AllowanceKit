import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(REPO_ROOT, "scripts", "review_policy.py");
const REVIEW_MD = path.join(REPO_ROOT, "REVIEW.md");

function runPolicy(args: string[]) {
  return spawnSync("python3", [SCRIPT, "--repo", REPO_ROOT, ...args], {
    encoding: "utf8",
    timeout: 15000,
  });
}

test("REVIEW.md validates against scripts/review_policy.py", () => {
  const res = runPolicy(["--validate-only", "--review-md", REVIEW_MD]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /ok:/);
});

test("review_policy classifies ordinary source changes as low-risk", () => {
  const res = runPolicy([
    "--review-md", REVIEW_MD, "--require-review-md",
    "--files", "src/money.ts", "test/money.test.ts",
    "--added", "12", "--deleted", "4",
    "--base-branch", "main", "--default-branch", "main",
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /RISK: low-risk/);
});

test("review_policy classifies human-gated paths as human-required", () => {
  for (const gated of ["REVIEW.md", "SECURITY.md", "src/wallet.ts", "src/dashboard-server.ts", "scripts/verify", ".claude/skills/verify-allowance-kit/SKILL.md"]) {
    const res = runPolicy([
      "--review-md", REVIEW_MD, "--require-review-md",
      "--files", gated,
      "--added", "5", "--deleted", "2",
      "--base-branch", "main", "--default-branch", "main",
    ]);
    assert.equal(res.status, 10, `${gated}: ${res.stdout} ${res.stderr}`);
    assert.match(res.stdout, /RISK: human-required/);
  }
});

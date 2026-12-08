import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { chromeLaunchArgs } from "../scripts/verifylib/chrome.ts";
import {
  COVERED_BINS,
  COVERED_CLI_COMMANDS,
  COVERED_DASHBOARD_ROUTES,
  COVERED_MCP_TOOLS,
  checkCoverage,
} from "../scripts/verifylib/coverage.ts";
import { createReporter, scrubbedEnv, validateLocalUrl } from "../scripts/verifylib/env.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function withTempRepo(fn: (dir: string) => void): void {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowance-verify-test-"));
  try {
    fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function seedFixtureRepo(dir: string): void {
  fs.mkdirSync(path.join(dir, "src"), { recursive: true });
  fs.mkdirSync(path.join(dir, "public"), { recursive: true });
  fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ bin: { allowance: "dist/cli.js" } }), "utf8");
  fs.writeFileSync(
    path.join(dir, "src", "cli.ts"),
    'function main(cmd: string) { switch (cmd) { case "init": break; case "status": break; } }\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "mcp.ts"),
    'export const TOOL_DEFINITIONS = [{ name: "get_budget", description: "budget" }];\n',
    "utf8",
  );
  fs.writeFileSync(
    path.join(dir, "src", "dashboard-server.ts"),
    'function h(url: string) { if (url === "/api/state") return 1; }\n',
    "utf8",
  );
  fs.writeFileSync(path.join(dir, "public", "dashboard.html"), "<h1>Dash</h1>\n", "utf8");
}

test("coverage discovers real allowance-kit surfaces and passes", () => {
  const res = checkCoverage(REPO_ROOT);
  assert.equal(res.ok, true, res.problems.join("; "));
  assert.ok(res.detail.surfaces > 0);
  assert.equal(res.detail.bins, Object.keys(COVERED_BINS).length);
  assert.equal(res.detail.cli, Object.keys(COVERED_CLI_COMMANDS).length);
  assert.equal(res.detail.mcp, Object.keys(COVERED_MCP_TOOLS).length);
  assert.equal(res.detail.dashboard, Object.keys(COVERED_DASHBOARD_ROUTES).length);
});

test("coverage fails when a new CLI command, MCP tool, or dashboard route has no check", () => {
  withTempRepo((dir) => {
    seedFixtureRepo(dir);
    const tables = {
      bins: { allowance: "dist/cli.js" },
      cli: { init: "cli", status: "cli" },
      mcp: { get_budget: "mcp" },
      dashboard: { "/": "dashboard", "/api/state": "dashboard" },
    };
    assert.equal(checkCoverage(dir, tables).ok, true);

    fs.writeFileSync(
      path.join(dir, "src", "cli.ts"),
      'function main(cmd: string) { switch (cmd) { case "init": break; case "status": break; case "extra": break; } }\n',
      "utf8",
    );
    const afterCli = checkCoverage(dir, tables);
    assert.equal(afterCli.ok, false);
    assert.ok(afterCli.problems.some((p) => p.includes("extra")));

    seedFixtureRepo(dir);
    fs.writeFileSync(
      path.join(dir, "src", "mcp.ts"),
      'export const TOOL_DEFINITIONS = [{ name: "get_budget" }, { name: "new_tool" }];\n',
      "utf8",
    );
    const afterMcp = checkCoverage(dir, tables);
    assert.equal(afterMcp.ok, false);
    assert.ok(afterMcp.problems.some((p) => p.includes("new_tool")));

    seedFixtureRepo(dir);
    fs.writeFileSync(
      path.join(dir, "src", "dashboard-server.ts"),
      'function h(url: string) { if (url === "/api/state") return 1; if (url === "/api/new") return 2; }\n',
      "utf8",
    );
    const afterDash = checkCoverage(dir, tables);
    assert.equal(afterDash.ok, false);
    assert.ok(afterDash.problems.some((p) => p.includes("/api/new")));
  });
});

test("coverage fails on zero surfaces and stale checks", () => {
  withTempRepo((dir) => {
    const empty = checkCoverage(dir, { bins: {}, cli: {}, mcp: {}, dashboard: {} });
    assert.equal(empty.ok, false);
    assert.ok(empty.problems.some((p) => p.includes("0 surfaces")));

    seedFixtureRepo(dir);
    const stale = checkCoverage(dir, {
      bins: { allowance: "dist/cli.js" },
      cli: { init: "cli", status: "cli", gone: "cli" },
      mcp: { get_budget: "mcp" },
      dashboard: { "/": "dashboard", "/api/state": "dashboard" },
    });
    assert.equal(stale.ok, false);
    assert.ok(stale.problems.some((p) => p.includes("gone")));
  });
});

test("summary matches checks, env scrubbing drops private keys, and Chrome disables MacAppCodeSignClone once", () => {
  withTempRepo((dir) => {
    const rep = createReporter("smoke", dir, () => {});
    rep.record("coverage", true, { detail: { surfaces: 4 } });
    rep.record("cli lifecycle", false, { problems: ["init failed"] });
    const sum = rep.buildSummary();
    assert.equal(sum.pass, false);
    assert.equal(sum.checks, 2);
    assert.deepEqual(sum.failed, ["cli lifecycle"]);
    assert.ok(sum.summary.startsWith("verify smoke FAIL "));
  });

  assert.equal(validateLocalUrl("http://127.0.0.1:4030"), "http://127.0.0.1:4030");
  assert.throws(() => validateLocalUrl("https://onewallie.com"));

  const prev = process.env.AGENT_PRIVATE_KEY;
  process.env.AGENT_PRIVATE_KEY = "0xdeadbeef";
  try {
    assert.equal(Object.prototype.hasOwnProperty.call(scrubbedEnv(), "AGENT_PRIVATE_KEY"), false);
  } finally {
    if (prev === undefined) delete process.env.AGENT_PRIVATE_KEY;
    else process.env.AGENT_PRIVATE_KEY = prev;
  }

  const args = chromeLaunchArgs("/tmp/profile");
  const flags = args.filter((a) => a.startsWith("--disable-features="));
  assert.equal(flags.length, 1);
  assert.ok(flags[0]!.includes("MacAppCodeSignClone"));
});

test("scripts/verify exits 2 on invalid --out or non-local --url", () => {
  const resOut = spawnSync(path.join(REPO_ROOT, "scripts", "verify"), ["coverage", "--out", path.join(REPO_ROOT, "src")], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(resOut.status, 2);

  const resUrl = spawnSync(path.join(REPO_ROOT, "scripts", "verify"), ["smoke", "--url", "https://example.com"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  });
  assert.equal(resUrl.status, 2);
});

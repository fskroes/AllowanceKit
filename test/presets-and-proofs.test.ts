import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  POLICY_PRESETS,
  POLICY_PRESET_NAMES,
  PolicyStore,
  PolicyValidationError,
  clonePolicy,
  isPrivateHost,
  policyWarnings,
  resolvePolicyField,
  resolvePolicyPreset,
  scrubPolicyTemplate,
} from "../src/policy.ts";
import { verifyAttestation, type SignedAttestation } from "../src/attestation.ts";
import { startDashboard } from "../src/dashboard-server.ts";
import { createAgent, topUp } from "../src/wallet.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const TEST_KEY = "0x" + "22".repeat(32);

async function withTmpDir<T>(fn: (dir: string) => T | Promise<T>): Promise<T> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowance-move03-"));
  try {
    return await fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: Record<string, string | undefined> = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn("node", [CLI, ...args], {
      env: { ...process.env, AGENT_PRIVATE_KEY: undefined, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("deterministic policy presets are defined, warning-free, and case-insensitive", () => {
  assert.deepEqual([...POLICY_PRESET_NAMES], ["research", "strict", "metered", "trader"]);
  for (const name of POLICY_PRESET_NAMES) {
    const cfg = resolvePolicyPreset(name.toUpperCase(), "my-agent");
    assert.equal(cfg.agentName, "my-agent");
    assert.deepEqual(
      policyWarnings({ ...cfg, killSwitch: false }),
      [],
      `preset ${name} must not emit policy warnings`,
    );
    assert.equal(cfg.totalBudgetUsd, POLICY_PRESETS[name].config.totalBudgetUsd);
    assert.equal(cfg.perCallMaxUsd, POLICY_PRESETS[name].config.perCallMaxUsd);
  }
  assert.throws(() => resolvePolicyPreset("nonexistent"), PolicyValidationError);
});

test("resolvePolicyField maps plain-language aliases to canonical policy fields", () => {
  assert.equal(resolvePolicyField("max-budget"), "totalBudgetUsd");
  assert.equal(resolvePolicyField("max-per-call"), "perCallMaxUsd");
  assert.equal(resolvePolicyField("window-limit"), "windowLimitUsd");
  assert.equal(resolvePolicyField("window-seconds"), "windowSeconds");
  assert.equal(resolvePolicyField("approve-above"), "requireApprovalAboveUsd");
  assert.equal(resolvePolicyField("allow-hosts"), "allowHostSuffixes");
  assert.equal(resolvePolicyField("block-hosts"), "blockedHosts");
  assert.equal(resolvePolicyField("pause"), "killSwitch");
  assert.equal(resolvePolicyField("perCallMaxUsd"), "perCallMaxUsd");
  assert.equal(resolvePolicyField("unknown-xyz"), undefined);
});

test("isPrivateHost and scrubPolicyTemplate strip internal hosts while keeping public domains", () => {
  for (const priv of [
    "localhost",
    "api.localhost",
    "127.0.0.1",
    "127.0.0.1:4030",
    "10.0.1.5",
    "172.16.0.9",
    "192.168.1.42",
    "169.254.169.254",
    "100.64.12.3",
    "[::1]:8080",
    "fd00::1",
    "svc.internal",
    "printer.local",
    "billing.corp",
    "redis",
  ]) {
    assert.equal(isPrivateHost(priv), true, `${priv} must be classified as private`);
  }
  for (const pub of ["api.weather.com", "data.polygon.io", "x402.org", "8.8.8.8"]) {
    assert.equal(isPrivateHost(pub), false, `${pub} must be classified as public`);
  }

  const { template, scrubbedHosts } = scrubPolicyTemplate({
    totalBudgetUsd: 15,
    perCallMaxUsd: 1,
    windowLimitUsd: 5,
    windowSeconds: 60,
    requireApprovalAboveUsd: 0.5,
    allowHostSuffixes: ["localhost", "10.0.0.8", "api.weather.com", "db.internal", "api.weather.com"],
    blockedHosts: ["192.168.0.1", "evil.example.com"],
  });
  assert.deepEqual(template.allowHostSuffixes, ["api.weather.com"]);
  assert.deepEqual(template.blockedHosts, ["evil.example.com"]);
  assert.deepEqual(scrubbedHosts.sort(), ["10.0.0.8", "192.168.0.1", "db.internal", "localhost"]);
});

test("clonePolicy copies limits and resets killSwitch without mutating the source", async () => {
  await withTmpDir((dir) => {
    const srcStore = new PolicyStore(dir, "alpha");
    srcStore.save({
      totalBudgetUsd: 42,
      perCallMaxUsd: 3,
      windowLimitUsd: 10,
      windowSeconds: 90,
      requireApprovalAboveUsd: 1.5,
      allowHostSuffixes: ["api.weather.com"],
      killSwitch: true,
    });

    const cloned = clonePolicy(dir, "alpha", "beta");
    assert.equal(cloned.agentName, "beta");
    assert.equal(cloned.totalBudgetUsd, 42);
    assert.equal(cloned.perCallMaxUsd, 3);
    assert.equal(cloned.killSwitch, false, "cloned policy must not inherit killSwitch");
    assert.deepEqual(cloned.allowHostSuffixes, ["api.weather.com"]);
    assert.equal(srcStore.load().killSwitch, true);

    assert.throws(() => clonePolicy(dir, "missing-agent", "gamma"), PolicyValidationError);
  });
});

test("CLI init --preset, plain-language flags, policy preset, and policy clone work end to end", async () => {
  await withTmpDir(async (dir) => {
    const initRes = await runCli([
      "init",
      "--preset",
      "strict",
      "--max-budget",
      "8",
      "--allow-hosts",
      "api.weather.com,api.search.com",
      "--agent",
      "scout",
      "--state",
      dir,
    ]);
    assert.equal(initRes.code, 0, initRes.stderr);
    assert.match(initRes.stdout, /preset\s+strict/);

    const scoutPolicy = new PolicyStore(dir, "scout").load();
    assert.equal(scoutPolicy.totalBudgetUsd, 8);
    assert.equal(scoutPolicy.perCallMaxUsd, 0.1);
    assert.deepEqual(scoutPolicy.allowHostSuffixes, ["api.weather.com", "api.search.com"]);

    const cloneRes = await runCli(["policy", "clone", "scout", "--agent", "scout-copy", "--state", dir]);
    assert.equal(cloneRes.code, 0, cloneRes.stderr);
    const copyPolicy = new PolicyStore(dir, "scout-copy").load();
    assert.equal(copyPolicy.totalBudgetUsd, 8);
    assert.deepEqual(copyPolicy.allowHostSuffixes, ["api.weather.com", "api.search.com"]);

    const plainRes = await runCli(["policy", "max-per-call", "0.40", "--agent", "scout-copy", "--state", dir]);
    assert.equal(plainRes.code, 0, plainRes.stderr);
    assert.equal(new PolicyStore(dir, "scout-copy").load().perCallMaxUsd, 0.4);

    const presetRes = await runCli(["policy", "preset", "trader", "--agent", "scout-copy", "--state", dir]);
    assert.equal(presetRes.code, 0, presetRes.stderr);
    assert.equal(new PolicyStore(dir, "scout-copy").load().totalBudgetUsd, 100);
  });
});

test("CLI init --from fetches a remote policy template and scrubs private hosts", async () => {
  const server = http.createServer((req, res) => {
    if (req.url === "/proof/prf_demo") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          id: "prf_demo",
          policy: {
            totalBudgetUsd: 25,
            perCallMaxUsd: 0.75,
            windowLimitUsd: 5,
            windowSeconds: 120,
            requireApprovalAboveUsd: 0.5,
            allowHostSuffixes: ["localhost", "10.0.0.4", "internal.corp", "api.weather.com"],
            blockedHosts: ["127.0.0.1", "bad.example.com"],
          },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };

  try {
    await withTmpDir(async (dir) => {
      const r = await runCli([
        "init",
        "--from",
        `http://127.0.0.1:${port}/proof/prf_demo`,
        "--max-per-call",
        "0.60",
        "--state",
        dir,
      ]);
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /private hosts removed/);

      const p = new PolicyStore(dir).load();
      assert.equal(p.totalBudgetUsd, 25);
      assert.equal(p.perCallMaxUsd, 0.6);
      assert.deepEqual(p.allowHostSuffixes, ["api.weather.com"]);
      assert.deepEqual(p.blockedHosts, ["bad.example.com"]);

      const badScheme = await runCli(["init", "--from", "file:///etc/passwd", "--state", dir]);
      assert.equal(badScheme.code, 1);
      assert.match(badScheme.stderr, /http:\/\/ or https:\/\//);
    });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("CLI attest signs, warns on --evidence, verifies, and publishes scrubbed proof", async () => {
  await withTmpDir(async (dir) => {
    const rt = createAgent(dir, "research-agent");
    topUp(rt, 10);
    rt.policyStore.save({ allowHostSuffixes: ["localhost", "10.0.0.2", "api.weather.com"] });
    rt.ledger.append({
      t: "payment",
      at: "2026-10-01T00:00:00.000Z",
      agent: "research-agent",
      url: "https://api.weather.com/v1",
      host: "api.weather.com",
      amountMicro: "250000",
      txHash: "0x" + "ab".repeat(32),
      balanceAfterMicro: "9750000",
    });
    rt.ledger.append({
      t: "blocked",
      at: "2026-10-01T00:01:00.000Z",
      agent: "research-agent",
      url: "https://evil.example/x",
      host: "evil.example",
      rule: "host_not_allowlisted",
      detail: "blocked",
      attemptedMicro: "500000",
    });

    const outPath = path.join(dir, "att.json");
    const attRes = await runCli(["attest", "--evidence", "--json", "--out", outPath, "--state", dir], {
      AGENT_PRIVATE_KEY: TEST_KEY,
    });
    assert.equal(attRes.code, 0, attRes.stderr);
    assert.match(attRes.stderr, /WARNING.*--evidence.*counterparties/i);

    const att = JSON.parse(attRes.stdout) as SignedAttestation;
    assert.equal(att.summary.payments, 1);
    assert.equal(att.summary.verifiableTxCount, 1);
    assert.equal(att.summary.blocks, 1);
    assert.deepEqual(att.summary.verifiableTxHashes, ["0x" + "ab".repeat(32)]);
    const verified = await verifyAttestation(att);
    assert.equal(verified.valid, true);

    const verifyCli = await runCli(["attest", "verify", outPath, "--state", dir]);
    assert.equal(verifyCli.code, 0, verifyCli.stderr);
    assert.match(verifyCli.stdout, /VERIFIED EIP-712 attestation/);

    let receivedBody: { attestation?: SignedAttestation; policy?: { allowHostSuffixes?: string[] } } | null = null;
    const mockCloud = http.createServer((req, res) => {
      if (req.method === "POST" && req.url === "/v1/proofs") {
        let raw = "";
        req.on("data", (c) => (raw += c));
        req.on("end", () => {
          receivedBody = JSON.parse(raw);
          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              ok: true,
              verified: true,
              id: "prf_0123456789abcdef",
              url: "https://app.onewallie.com/proof/prf_0123456789abcdef",
              templateUrl: "https://app.onewallie.com/proof/prf_0123456789abcdef.json",
              initCommand: "npx allowance-kit init --from https://app.onewallie.com/proof/prf_0123456789abcdef",
              policy: receivedBody?.policy,
            }),
          );
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((r) => mockCloud.listen(0, "127.0.0.1", () => r()));
    const { port } = mockCloud.address() as { port: number };
    try {
      const pubRes = await runCli(
        ["attest", "--publish", "--cloud-url", `http://127.0.0.1:${port}`, "--state", dir],
        { AGENT_PRIVATE_KEY: TEST_KEY },
      );
      assert.equal(pubRes.code, 0, pubRes.stderr);
      assert.match(pubRes.stdout, /proof\/prf_0123456789abcdef/);
      assert.match(pubRes.stdout, /npx allowance-kit init --from/);
      assert.deepEqual(receivedBody?.policy?.allowHostSuffixes, ["api.weather.com"]);
    } finally {
      await new Promise<void>((r) => mockCloud.close(() => r()));
    }
  });
});

test("dashboard POST /api/policy and POST /api/proof validate auth, update limits, and return scrubbed proofs", async () => {
  await withTmpDir(async (dir) => {
    const rt = createAgent(dir);
    topUp(rt, 10);
    const { server, token } = await startDashboard(rt, 0);
    const { port } = server.address() as { port: number };
    const base = `http://127.0.0.1:${port}`;
    const headers = { "x-allowance-token": token, "content-type": "application/json" };

    try {
      const unauthPol = await fetch(`${base}/api/policy`, { method: "POST", body: JSON.stringify({ preset: "strict" }) });
      assert.equal(unauthPol.status, 401);

      const badPreset = await fetch(`${base}/api/policy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ preset: "bogus" }),
      });
      assert.equal(badPreset.status, 400);

      const applyPreset = await fetch(`${base}/api/policy`, {
        method: "POST",
        headers,
        body: JSON.stringify({ preset: "metered", patch: { allowHostSuffixes: ["localhost", "api.weather.com"] } }),
      });
      assert.equal(applyPreset.status, 200);
      const applyBody = (await applyPreset.json()) as {
        ok: boolean;
        policy: { totalBudgetUsd: number; perCallMaxUsd: number; allowHostSuffixes: string[] };
      };
      assert.equal(applyBody.ok, true);
      assert.equal(applyBody.policy.totalBudgetUsd, 20);
      assert.equal(applyBody.policy.perCallMaxUsd, 0.25);
      assert.deepEqual(applyBody.policy.allowHostSuffixes, ["localhost", "api.weather.com"]);

      const changes = rt.ledger.read().filter((e) => e.t === "policy_change");
      assert.ok(changes.length >= 2, "dashboard policy edit writes policy_change ledger events");

      const unauthProof = await fetch(`${base}/api/proof`, { method: "POST", body: "{}" });
      assert.equal(unauthProof.status, 401);

      const prevKey = process.env.AGENT_PRIVATE_KEY;
      delete process.env.AGENT_PRIVATE_KEY;
      try {
        const unsignedProof = await fetch(`${base}/api/proof`, {
          method: "POST",
          headers,
          body: JSON.stringify({ includeEvidence: true }),
        });
        assert.equal(unsignedProof.status, 200);
        const uBody = (await unsignedProof.json()) as {
          ok: boolean;
          signed: boolean;
          warning?: string;
          policy: { allowHostSuffixes: string[] };
          scrubbedHosts: string[];
        };
        assert.equal(uBody.ok, true);
        assert.equal(uBody.signed, false);
        assert.match(uBody.warning ?? "", /counterparties/i);
        assert.deepEqual(uBody.policy.allowHostSuffixes, ["api.weather.com"]);
        assert.deepEqual(uBody.scrubbedHosts, ["localhost"]);

        process.env.AGENT_PRIVATE_KEY = TEST_KEY;
        const signedProof = await fetch(`${base}/api/proof`, {
          method: "POST",
          headers,
          body: JSON.stringify({ includeEvidence: false }),
        });
        assert.equal(signedProof.status, 200);
        const sBody = (await signedProof.json()) as { ok: boolean; signed: boolean; attestation: SignedAttestation };
        assert.equal(sBody.ok, true);
        assert.equal(sBody.signed, true);
        const v = await verifyAttestation(sBody.attestation);
        assert.equal(v.valid, true);
      } finally {
        if (prevKey === undefined) delete process.env.AGENT_PRIVATE_KEY;
        else process.env.AGENT_PRIVATE_KEY = prevKey;
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Facilitator } from "../../src/chain.ts";
import { usd } from "../../src/money.ts";
import { paymentGate } from "../../src/seller.ts";
import { auditDashboardInChrome } from "./chrome.ts";
import {
  COVERED_BINS,
  COVERED_CLI_COMMANDS,
  COVERED_DASHBOARD_ROUTES,
  COVERED_MCP_TOOLS,
  checkCoverage,
} from "./coverage.ts";
import { createReporter, resolveArtifactsDir, scrubbedEnv, validateLocalUrl } from "./env.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, "..", "..");
const ALL_LAYERS = ["coverage", "build", "cli", "mcp", "dashboard", "tree"];

interface CliOpts {
  help?: boolean;
  mode: string;
  only: string | null;
  out: string | null;
  url: string | null;
  repo: string;
}

function parseArgs(argv: string[]): CliOpts {
  const opts: CliOpts = { mode: "", only: null, out: null, url: null, repo: DEFAULT_ROOT };
  const rest: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--only") opts.only = argv[++i] ?? null;
    else if (arg === "--out") opts.out = argv[++i] ?? null;
    else if (arg === "--url") opts.url = argv[++i] ?? null;
    else if (arg === "--repo") opts.repo = argv[++i] ?? DEFAULT_ROOT;
    else if (arg === "-h" || arg === "--help") return { ...opts, help: true };
    else if (arg.startsWith("-")) throw new Error(`unknown flag: ${arg}`);
    else rest.push(arg);
  }
  opts.mode = rest[0] ?? "";
  if (!["smoke", "list", "coverage", "cli", "mcp", "dashboard"].includes(opts.mode)) {
    throw new Error("usage: scripts/verify <smoke|list|coverage|cli|mcp|dashboard> [--only LAYERS] [--out DIR] [--url http://127.0.0.1:PORT]");
  }
  if (opts.only && opts.mode !== "smoke") {
    throw new Error("--only is only valid with smoke");
  }
  return opts;
}

function gitStatusSnapshot(repoRoot: string): string | null {
  const res = spawnSync("git", ["-C", repoRoot, "status", "--porcelain"], { encoding: "utf8" });
  return res.status === 0 ? res.stdout : null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function runCli(
  repoRoot: string,
  args: string[],
  env: Record<string, string>,
  logPath?: string,
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [path.join(repoRoot, "dist", "cli.js"), ...args], {
      cwd: repoRoot,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    proc.stdout.on("data", (d) => { stdout += String(d); });
    proc.stderr.on("data", (d) => { stderr += String(d); });
    const timer = setTimeout(() => {
      try { proc.kill("SIGTERM"); } catch {}
    }, 30000);
    proc.on("close", (status) => {
      clearTimeout(timer);
      if (logPath) {
        fs.appendFileSync(logPath, `$ cli ${args.join(" ")}\nexit=${status}\n${stdout}${stderr}\n---\n`, "utf8");
      }
      resolve({ status, stdout, stderr });
    });
  });
}

async function startMockSeller(): Promise<{ baseUrl: string; close: () => Promise<void> }> {
  let seq = 0;
  const facilitator: Facilitator = {
    async verify(payment) {
      return { isValid: true, payer: typeof payment.from === "string" ? payment.from : "0xverify" };
    },
    async settle() {
      seq += 1;
      return { success: true, txHash: `0xverify${seq.toString(16).padStart(16, "0")}`, network: "mock-ledger" };
    },
  };
  const cheapGate = paymentGate(
    { priceMicro: usd(0.05), description: "verify cheap quote", payTo: "0x000000000000000000000000000000000000dEaD", facilitator },
    (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, tier: "cheap" }));
    },
  );
  const gatedGate = paymentGate(
    { priceMicro: usd(0.35), description: "verify gated report", payTo: "0x000000000000000000000000000000000000dEaD", facilitator },
    (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true, tier: "gated" }));
    },
  );
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/cheap") return cheapGate(req, res);
    if (pathname === "/gated") return gatedGate(req, res);
    res.writeHead(404);
    res.end("not found");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    baseUrl: `http://localhost:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function runMcpSmoke(repoRoot: string, stateDir: string, sellerUrl: string, artifactsDir: string) {
  const logPath = path.join(artifactsDir, "mcp.log");
  const env = scrubbedEnv({ ALLOWANCE_STATE_DIR: stateDir });
  const proc = spawn(process.execPath, [path.join(repoRoot, "dist", "mcp-bin.js")], {
    cwd: repoRoot,
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrChunks: string[] = [];
  proc.stderr.on("data", (d) => stderrChunks.push(String(d)));

  let buffer = "";
  const responses = new Map<number, Record<string, unknown>>();
  const waiters = new Map<number, (val: Record<string, unknown>) => void>();

  proc.stdout.on("data", (chunk) => {
    buffer += String(chunk);
    let idx: number;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as { id?: number };
        if (typeof msg.id === "number") {
          const w = waiters.get(msg.id);
          if (w) {
            waiters.delete(msg.id);
            w(msg as Record<string, unknown>);
          } else {
            responses.set(msg.id, msg as Record<string, unknown>);
          }
        }
      } catch {}
    }
  });

  let nextId = 0;
  function rpc(method: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const id = ++nextId;
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    if (responses.has(id)) {
      const hit = responses.get(id)!;
      responses.delete(id);
      return Promise.resolve(hit);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        waiters.delete(id);
        reject(new Error(`MCP timeout on ${method}`));
      }, 15000);
      waiters.set(id, (val) => {
        clearTimeout(timer);
        resolve(val);
      });
    });
  }

  const problems: string[] = [];
  const detail: Record<string, unknown> = {};
  try {
    const init = await rpc("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "verify-allowance-kit", version: "1.0.0" },
    });
    if (!init.result) problems.push("initialize returned no result");
    proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

    const listed = await rpc("tools/list", {});
    const tools = ((listed.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((t) => t.name).sort();
    detail.tools = tools;
    const expectedTools = Object.keys(COVERED_MCP_TOOLS).sort();
    if (JSON.stringify(tools) !== JSON.stringify(expectedTools)) {
      problems.push(`tools/list mismatch: got ${tools.join(",")}, expected ${expectedTools.join(",")}`);
    }

    const budget = await rpc("tools/call", { name: "get_budget", arguments: {} });
    const budgetText = ((budget.result as { content?: Array<{ text?: string }> } | undefined)?.content?.[0]?.text) ?? "";
    if (!budgetText || (budget.result as { isError?: boolean } | undefined)?.isError) {
      problems.push(`get_budget failed: ${budgetText}`);
    }

    const channels = await rpc("tools/call", { name: "list_channels", arguments: {} });
    if ((channels.result as { isError?: boolean } | undefined)?.isError) {
      problems.push("list_channels returned isError");
    }

    const reclaim = await rpc("tools/call", { name: "reclaim_channel", arguments: { id: "nonexistent" } });
    if (!reclaim.result) problems.push("reclaim_channel returned no result");

    const decide = await rpc("tools/call", { name: "decide_approval", arguments: { id: "apr-missing", approve: false } });
    if (!decide.result) problems.push("decide_approval returned no result");

    const pay = await rpc("tools/call", { name: "pay_fetch", arguments: { url: `${sellerUrl}/cheap`, taskId: "verify-task-1" } });
    const payRes = pay.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    if (!payRes || payRes.isError) {
      problems.push(`pay_fetch failed: ${payRes?.content?.[0]?.text ?? "no result"}`);
    }
    detail.payOk = Boolean(payRes && !payRes.isError);

    const outcome = await rpc("tools/call", {
      name: "report_outcome",
      arguments: { taskId: "verify-task-1", status: "succeeded", valueMicro: "250000", note: "verify smoke" },
    });
    const outRes = outcome.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined;
    if (!outRes || outRes.isError) {
      problems.push(`report_outcome failed: ${outRes?.content?.[0]?.text ?? "no result"}`);
    }
    detail.outcomeOk = Boolean(outRes && !outRes.isError);
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  } finally {
    try { proc.kill("SIGTERM"); } catch {}
    fs.writeFileSync(logPath, `stderr:\n${stderrChunks.join("")}\n`, "utf8");
  }

  return { ok: problems.length === 0, problems, detail };
}

function printList(): void {
  const items = [
    { name: "coverage", layer: "coverage" },
    { name: "build", layer: "build" },
    { name: "cli help and version", layer: "cli" },
    { name: "cli lifecycle", layer: "cli" },
    { name: "cli pay and approvals", layer: "cli" },
    { name: "cli demo", layer: "cli" },
    { name: "mcp stdio tools", layer: "mcp" },
    { name: "dashboard start", layer: "dashboard" },
    ...Object.keys(COVERED_DASHBOARD_ROUTES).filter((r) => r.startsWith("/api/")).map((r) => ({ name: `dashboard ${r}`, layer: "dashboard" })),
    { name: "dashboard page /", layer: "dashboard" },
    { name: "tree", layer: "tree" },
  ];
  process.stdout.write(JSON.stringify({ checks: items }, null, 2) + "\n");
}

async function main(): Promise<number> {
  let opts: CliOpts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`verify: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }
  if (opts.help) {
    process.stdout.write("Usage: scripts/verify <smoke|list|coverage|cli|mcp|dashboard> [--only LAYERS] [--out DIR] [--url http://127.0.0.1:PORT]\n");
    return 0;
  }
  if (opts.mode === "list") {
    printList();
    return 0;
  }

  const repoRoot = path.resolve(opts.repo);
  let externalUrl: string | null = null;
  let artifactsDir: string;
  try {
    if (opts.url) externalUrl = validateLocalUrl(opts.url);
    artifactsDir = resolveArtifactsDir(opts.out, repoRoot, "verify-allowance-kit");
  } catch (err) {
    process.stderr.write(`verify: ${err instanceof Error ? err.message : String(err)}\n`);
    return 2;
  }

  let layers: string[];
  if (opts.mode === "smoke") {
    layers = opts.only ? opts.only.split(",").map((s) => s.trim()).filter(Boolean) : [...ALL_LAYERS];
    const bad = layers.filter((l) => !ALL_LAYERS.includes(l));
    if (bad.length) {
      process.stderr.write(`verify: unknown layer(s): ${bad.join(", ")}\n`);
      return 2;
    }
  } else if (opts.mode === "coverage") {
    layers = ["coverage"];
  } else {
    layers = ["build", opts.mode];
  }

  const reporter = createReporter(opts.mode, artifactsDir);
  const cleanups: Array<() => Promise<void>> = [];
  let finished = false;

  async function runCleanups(): Promise<void> {
    while (cleanups.length) {
      const fn = cleanups.pop()!;
      try { await fn(); } catch {}
    }
  }

  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) {
    process.on(sig, async () => {
      if (finished) return;
      finished = true;
      reporter.record(`signal ${sig}`, false, { problems: [`stopped by ${sig}`] });
      await runCleanups();
      process.exit(reporter.finalize());
    });
  }

  const initialGit = gitStatusSnapshot(repoRoot);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "allowance-verify-state-"));
  cleanups.push(async () => { fs.rmSync(workDir, { recursive: true, force: true }); });
  const stateDir = path.join(workDir, "state");
  const demoDir = path.join(workDir, "demo");

  try {
    if (layers.includes("coverage")) {
      const cov = checkCoverage(repoRoot);
      reporter.record("coverage", cov.ok, { layer: "coverage", detail: cov.detail, problems: cov.problems });
    }

    let buildOk = true;
    if (layers.includes("build")) {
      const res = spawnSync("npm", ["run", "build"], {
        cwd: repoRoot,
        env: scrubbedEnv(),
        encoding: "utf8",
        timeout: 120000,
      });
      fs.writeFileSync(path.join(artifactsDir, "build.log"), `${res.stdout ?? ""}\n${res.stderr ?? ""}`, "utf8");
      const missingBins = Object.values(COVERED_BINS).filter((rel) => !fs.existsSync(path.join(repoRoot, rel)));
      buildOk = res.status === 0 && missingBins.length === 0;
      reporter.record("build", buildOk, {
        layer: "build",
        detail: { exit: res.status },
        problems: buildOk
          ? []
          : [
              ...(res.status !== 0 ? [`npm run build exited ${res.status}`, (res.stderr || res.stdout || "").trim().slice(-400)] : []),
              ...missingBins.map((b) => `missing built bin: ${b}`),
            ],
      });
    }

    const env = scrubbedEnv();
    const cliLog = path.join(artifactsDir, "cli.log");

    let seller: { baseUrl: string; close: () => Promise<void> } | null = null;
    if (buildOk && (layers.includes("cli") || layers.includes("mcp"))) {
      seller = await startMockSeller();
      cleanups.push(() => seller!.close());
    }

    if (layers.includes("cli")) {
      if (!buildOk) {
        reporter.record("cli help and version", true, { layer: "cli", skipped: true, detail: "build failed" });
        reporter.record("cli lifecycle", true, { layer: "cli", skipped: true, detail: "build failed" });
        reporter.record("cli pay and approvals", true, { layer: "cli", skipped: true, detail: "build failed" });
        reporter.record("cli demo", true, { layer: "cli", skipped: true, detail: "build failed" });
      } else {
        const helpRes = await runCli(repoRoot, ["--help"], env, cliLog);
        const verRes = await runCli(repoRoot, ["--version"], env, cliLog);
        const badRes = await runCli(repoRoot, ["no-such-command"], env, cliLog);
        const hp: string[] = [];
        if (helpRes.status !== 0 || !helpRes.stdout.includes("Commands")) hp.push(`--help exited ${helpRes.status}`);
        if (verRes.status !== 0 || !verRes.stdout.trim()) hp.push(`--version exited ${verRes.status}`);
        if (badRes.status === 0) hp.push("unknown command exited 0");
        reporter.record("cli help and version", hp.length === 0, {
          layer: "cli",
          detail: { version: verRes.stdout.trim(), unknownExit: badRes.status },
          problems: hp,
        });

        const lp: string[] = [];
        const steps: Array<[string, string[]]> = [
          ["init", ["init", "--state", stateDir]],
          ["topup", ["topup", "5.00", "--state", stateDir]],
          ["fund", ["fund", "2.00", "--agent", "sub-verify", "--state", stateDir]],
          ["sweep", ["sweep", "1.00", "--agent", "sub-verify", "--state", stateDir]],
          ["status", ["status", "--state", stateDir]],
          ["agents", ["agents", "--state", stateDir]],
          ["policy show", ["policy", "--state", stateDir]],
          ["policy presets", ["policy", "presets", "--json", "--state", stateDir]],
          ["policy preset strict", ["policy", "preset", "strict", "--agent", "preset-agent", "--state", stateDir]],
          ["policy clone", ["policy", "clone", "preset-agent", "--agent", "cloned-agent", "--state", stateDir]],
          ["policy set", ["policy", "perCallMaxUsd", "0.50", "--state", stateDir]],
          ["audit", ["audit", "--json", "--state", stateDir]],
          ["channels", ["channels", "list", "--json", "--state", stateDir]],
          ["notify", ["notify", "--state", stateDir]],
          ["doctor", ["doctor", "--state", stateDir]],
        ];
        for (const [label, args] of steps) {
          const r = await runCli(repoRoot, args, env, cliLog);
          if (r.status !== 0) lp.push(`${label} exited ${r.status}: ${(r.stderr || r.stdout).trim().slice(-200)}`);
          if (label === "audit" && r.status === 0) {
            try {
              const raw = r.stdout.trim();
              const parsed = raw.startsWith("[")
                ? (JSON.parse(raw) as unknown[])
                : raw.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
              if (!Array.isArray(parsed) || parsed.length < 2) lp.push(`audit expected >=2 events, got ${parsed.length}`);
            } catch {
              lp.push("audit --json was not valid JSON or JSONL");
            }
          }
        }
        const attestOut = path.join(workDir, "verify-attestation.json");
        const attestEnv = { ...env, AGENT_PRIVATE_KEY: "0x" + "11".repeat(32) };
        const attRes = await runCli(repoRoot, ["attest", "--json", "--out", attestOut, "--state", stateDir], attestEnv, cliLog);
        if (attRes.status !== 0) {
          lp.push(`attest exited ${attRes.status}: ${(attRes.stderr || attRes.stdout).trim().slice(-200)}`);
        } else {
          const verAtt = await runCli(repoRoot, ["attest", "verify", attestOut, "--state", stateDir], env, cliLog);
          if (verAtt.status !== 0 || !verAtt.stdout.includes("VERIFIED")) {
            lp.push(`attest verify failed (exit ${verAtt.status}): ${(verAtt.stderr || verAtt.stdout).trim().slice(-200)}`);
          }
        }
        reporter.record("cli lifecycle", lp.length === 0, { layer: "cli", detail: { commands: steps.length }, problems: lp });

        const pp: string[] = [];
        const cheapPay = await runCli(repoRoot, ["pay", `${seller!.baseUrl}/cheap`, "--state", stateDir], env, cliLog);
        if (cheapPay.status !== 0) pp.push(`pay /cheap exited ${cheapPay.status}: ${(cheapPay.stderr || cheapPay.stdout).trim().slice(-200)}`);

        const gated1 = await runCli(repoRoot, ["pay", `${seller!.baseUrl}/gated`, "--state", stateDir], env, cliLog);
        const aprList1 = await runCli(repoRoot, ["approvals", "--state", stateDir], env, cliLog);
        const idMatch1 = (aprList1.stdout + gated1.stdout + gated1.stderr).match(/\bapr_[A-Za-z0-9_-]+|\b[a-f0-9]{8,}\b/i);
        const apr1Id = idMatch1?.[0] ?? "";
        if (!apr1Id) {
          pp.push("expected an approval id after gated pay");
        } else {
          const approveRes = await runCli(repoRoot, ["approve", apr1Id, "--state", stateDir], env, cliLog);
          if (approveRes.status !== 0) pp.push(`approve ${apr1Id} exited ${approveRes.status}`);
          const retryPay = await runCli(repoRoot, ["pay", `${seller!.baseUrl}/gated`, "--state", stateDir], env, cliLog);
          if (retryPay.status !== 0) pp.push(`pay /gated after approve exited ${retryPay.status}`);
        }

        await runCli(repoRoot, ["topup", "2.00", "--agent", "deny-agent", "--state", stateDir], env, cliLog);
        const gatedDeny = await runCli(repoRoot, ["pay", `${seller!.baseUrl}/gated`, "--agent", "deny-agent", "--state", stateDir], env, cliLog);
        const aprList2 = await runCli(repoRoot, ["approvals", "--agent", "deny-agent", "--state", stateDir], env, cliLog);
        const idMatch2 = (aprList2.stdout + gatedDeny.stdout + gatedDeny.stderr).match(/\bapr_[A-Za-z0-9_-]+|\b[a-f0-9]{8,}\b/i);
        const apr2Id = idMatch2?.[0] ?? "";
        if (!apr2Id) {
          pp.push("expected a second approval id for deny check");
        } else {
          const denyRes = await runCli(repoRoot, ["deny", apr2Id, "--agent", "deny-agent", "--state", stateDir], env, cliLog);
          if (denyRes.status !== 0) pp.push(`deny ${apr2Id} exited ${denyRes.status}`);
        }
        reporter.record("cli pay and approvals", pp.length === 0, {
          layer: "cli",
          detail: { approvedId: apr1Id || null, deniedId: apr2Id || null },
          problems: pp,
        });

        const demoRes = await runCli(repoRoot, ["demo", demoDir], env, path.join(artifactsDir, "demo.log"));
        const dp: string[] = [];
        if (demoRes.status !== 0) dp.push(`demo exited ${demoRes.status}: ${(demoRes.stderr || demoRes.stdout).trim().slice(-200)}`);
        if (!demoRes.stdout.includes("PAID")) dp.push("demo stdout missing PAID line");
        reporter.record("cli demo", dp.length === 0, { layer: "cli", detail: { exit: demoRes.status }, problems: dp });
      }
    }

    if (layers.includes("mcp")) {
      if (!buildOk) {
        reporter.record("mcp stdio tools", true, { layer: "mcp", skipped: true, detail: "build failed" });
      } else {
        if (!fs.existsSync(stateDir)) {
          await runCli(repoRoot, ["init", "--state", stateDir], env, cliLog);
          await runCli(repoRoot, ["topup", "5.00", "--state", stateDir], env, cliLog);
        }
        const mcpRes = await runMcpSmoke(repoRoot, stateDir, seller!.baseUrl, artifactsDir);
        reporter.record("mcp stdio tools", mcpRes.ok, { layer: "mcp", detail: mcpRes.detail, problems: mcpRes.problems });
      }
    }

    if (layers.includes("dashboard")) {
      if (!buildOk && !externalUrl) {
        reporter.record("dashboard start", true, { layer: "dashboard", skipped: true, detail: "build failed" });
        for (const r of Object.keys(COVERED_DASHBOARD_ROUTES)) {
          reporter.record(r === "/" ? "dashboard page /" : `dashboard ${r}`, true, { layer: "dashboard", skipped: true, detail: "build failed" });
        }
      } else {
        if (!fs.existsSync(stateDir)) {
          await runCli(repoRoot, ["init", "--state", stateDir], env, cliLog);
          await runCli(repoRoot, ["topup", "5.00", "--state", stateDir], env, cliLog);
        }
        let baseUrl = externalUrl;
        let token = "";
        let dashProc: ReturnType<typeof spawn> | null = null;
        if (!baseUrl) {
          const port = await freePort();
          const dashLog = path.join(artifactsDir, "dashboard.log");
          const logFd = fs.openSync(dashLog, "a");
          dashProc = spawn(process.execPath, [path.join(repoRoot, "dist", "cli.js"), "dashboard", "--state", stateDir, "--port", String(port)], {
            cwd: repoRoot,
            env,
            stdio: ["ignore", logFd, logFd],
            detached: true,
          });
          cleanups.push(async () => {
            try {
              if (dashProc && dashProc.exitCode === null && dashProc.pid) {
                process.kill(-dashProc.pid, "SIGTERM");
                await new Promise<void>((resolve) => {
                  const t = setTimeout(resolve, 3000);
                  dashProc!.once("exit", () => { clearTimeout(t); resolve(); });
                });
                if (dashProc.exitCode === null) process.kill(-dashProc.pid, "SIGKILL");
              }
            } catch {}
            try { fs.closeSync(logFd); } catch {}
          });

          const targetUrl = `http://127.0.0.1:${port}`;
          const deadline = Date.now() + 15000;
          let ready = false;
          while (Date.now() < deadline) {
            if (dashProc.exitCode !== null) break;
            try {
              const r = await fetch(`${targetUrl}/`);
              if (r.status === 200) {
                ready = true;
                break;
              }
            } catch {}
            await new Promise((r) => setTimeout(r, 100));
          }
          if (ready) {
            baseUrl = targetUrl;
            const tokFile = path.join(stateDir, "dashboard-token");
            token = fs.existsSync(tokFile) ? fs.readFileSync(tokFile, "utf8").trim() : "";
            reporter.record("dashboard start", true, { layer: "dashboard", detail: { url: baseUrl } });
          } else {
            const tail = fs.existsSync(dashLog) ? fs.readFileSync(dashLog, "utf8").trim().slice(-300) : "";
            reporter.record("dashboard start", false, {
              layer: "dashboard",
              problems: [`dashboard did not answer (exit ${dashProc.exitCode}): ${tail}`],
            });
          }
        }

        const apiRoutes = Object.keys(COVERED_DASHBOARD_ROUTES).filter((r) => r.startsWith("/api/"));
        for (const route of apiRoutes) {
          if (!baseUrl) {
            reporter.record(`dashboard ${route}`, true, { layer: "dashboard", skipped: true, detail: "dashboard did not start" });
            continue;
          }
          if (!token) {
            reporter.record(`dashboard ${route}`, true, { layer: "dashboard", skipped: true, detail: "external --url has no managed token" });
            continue;
          }
          const problems: string[] = [];
          const headers = { "X-Allowance-Token": token, "Content-Type": "application/json" };
          let detail: Record<string, unknown> = {};
          if (route === "/api/state") {
            const unauth = await fetch(`${baseUrl}/api/state`);
            const auth = await fetch(`${baseUrl}/api/state`, { headers });
            const body = (await auth.json().catch(() => null)) as { agents?: string[] } | null;
            detail = { unauth: unauth.status, auth: auth.status, agents: body?.agents?.length ?? 0 };
            if (unauth.status !== 401) problems.push(`unauth status ${unauth.status}, expected 401`);
            if (auth.status !== 200 || !Array.isArray(body?.agents) || body.agents.length === 0) {
              problems.push(`auth status ${auth.status}`);
            }
          } else if (route === "/api/kill") {
            const unauth = await fetch(`${baseUrl}/api/kill`, { method: "POST", body: JSON.stringify({ on: true }) });
            const onRes = await fetch(`${baseUrl}/api/kill`, { method: "POST", headers, body: JSON.stringify({ on: true }) });
            const offRes = await fetch(`${baseUrl}/api/kill`, { method: "POST", headers, body: JSON.stringify({ on: false }) });
            detail = { unauth: unauth.status, on: onRes.status, off: offRes.status };
            if (unauth.status !== 401) problems.push(`unauth status ${unauth.status}, expected 401`);
            if (onRes.status !== 200 || offRes.status !== 200) problems.push(`toggle statuses on=${onRes.status} off=${offRes.status}`);
          } else if (route === "/api/channels") {
            const unauth = await fetch(`${baseUrl}/api/channels`, { method: "POST", body: "{}" });
            const auth = await fetch(`${baseUrl}/api/channels`, { method: "POST", headers, body: JSON.stringify({ action: "reconcile" }) });
            detail = { unauth: unauth.status, auth: auth.status };
            if (unauth.status !== 401) problems.push(`unauth status ${unauth.status}, expected 401`);
            if (auth.status !== 400) problems.push(`practice mode expected 400, got ${auth.status}`);
          } else if (route === "/api/approvals") {
            const unauth = await fetch(`${baseUrl}/api/approvals`, { method: "POST", body: "{}" });
            const auth = await fetch(`${baseUrl}/api/approvals`, { method: "POST", headers, body: JSON.stringify({ id: "missing", approve: false }) });
            detail = { unauth: unauth.status, auth: auth.status };
            if (unauth.status !== 401) problems.push(`unauth status ${unauth.status}, expected 401`);
            if (auth.status !== 404 && auth.status !== 400) problems.push(`unknown approval expected 404/400, got ${auth.status}`);
          } else if (route === "/api/policy") {
            const unauth = await fetch(`${baseUrl}/api/policy`, { method: "POST", body: "{}" });
            const bad = await fetch(`${baseUrl}/api/policy`, { method: "POST", headers, body: JSON.stringify({ preset: "nope" }) });
            const okRes = await fetch(`${baseUrl}/api/policy`, { method: "POST", headers, body: JSON.stringify({ preset: "research" }) });
            detail = { unauth: unauth.status, bad: bad.status, ok: okRes.status };
            if (unauth.status !== 401) problems.push(`unauth status ${unauth.status}, expected 401`);
            if (bad.status !== 400) problems.push(`invalid preset expected 400, got ${bad.status}`);
            if (okRes.status !== 200) problems.push(`valid preset expected 200, got ${okRes.status}`);
          } else if (route === "/api/proof") {
            const unauth = await fetch(`${baseUrl}/api/proof`, { method: "POST", body: "{}" });
            const okRes = await fetch(`${baseUrl}/api/proof`, { method: "POST", headers, body: JSON.stringify({}) });
            const body = (await okRes.json().catch(() => null)) as { ok?: boolean; policy?: unknown } | null;
            detail = { unauth: unauth.status, ok: okRes.status };
            if (unauth.status !== 401) problems.push(`unauth status ${unauth.status}, expected 401`);
            if (okRes.status !== 200 || !body?.ok || !body?.policy) problems.push(`proof preview status ${okRes.status}`);
          }
          reporter.record(`dashboard ${route}`, problems.length === 0, { layer: "dashboard", detail, problems });
        }

        if (!baseUrl) {
          reporter.record("dashboard page /", true, { layer: "dashboard", skipped: true, detail: "dashboard did not start" });
        } else {
          const audit = await auditDashboardInChrome(baseUrl, artifactsDir);
          reporter.record("dashboard page /", audit.ok, { layer: "dashboard", detail: audit.detail, problems: audit.problems });
        }
      }
    }

    if (layers.includes("tree")) {
      const afterGit = gitStatusSnapshot(repoRoot);
      const ok = initialGit !== null && afterGit === initialGit;
      reporter.record("tree", ok, {
        layer: "tree",
        problems: ok ? [] : ["git status changed during verify run"],
      });
    }
  } finally {
    await runCleanups();
  }

  finished = true;
  return reporter.finalize();
}

process.exit(await main());

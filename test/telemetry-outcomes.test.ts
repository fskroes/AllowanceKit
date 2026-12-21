import { after, test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { createAgent, recordOutcome, topUp } from "../src/wallet.ts";
import { createLiveAgent } from "../src/live.ts";
import { payingFetch } from "../src/payer.ts";
import { paymentGate } from "../src/seller.ts";
import { MockChain } from "../src/chain.ts";
import { handleToolCall } from "../src/mcp.ts";
import { computeTelemetry } from "../src/telemetry.ts";
import { startDashboard } from "../src/dashboard-server.ts";
import { NotifyStore } from "../src/notify.ts";
import { usd } from "../src/money.ts";

const KEY = "0x" + "11".repeat(32);

const TMP_DIRS: string[] = [];

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowance-telemetry-"));
  TMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

async function startSeller(accountsPath: string): Promise<{ baseUrl: string; close(): Promise<void> }> {
  const chain = new MockChain(accountsPath);
  const okGate = paymentGate(
    { priceMicro: usd(0.02), description: "ok quote", payTo: "0xSeller0000000000000000000000000000000001", facilitator: chain },
    (_req, res) => {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ ok: true }));
    },
  );
  const failAfterPayGate = paymentGate(
    { priceMicro: usd(0.04), description: "flaky quote", payTo: "0xSeller0000000000000000000000000000000001", facilitator: chain },
    (_req, res) => {
      res.statusCode = 500;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: "downstream failure" }));
    },
  );
  const server = http.createServer((req, res) => {
    const pathname = (req.url ?? "/").split("?")[0];
    if (pathname === "/ok") return okGate(req, res);
    if (pathname === "/flaky") return failAfterPayGate(req, res);
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  return {
    baseUrl: `http://localhost:${port}`,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

test("payingFetch captures httpStatus, latencyMs, and taskId on ledger payment rows", async () => {
  const dir = tmpDir();
  const rt = createAgent(dir);
  topUp(rt, 5);
  const seller = await startSeller(path.join(dir, "accounts.json"));
  try {
    const r1 = await payingFetch(rt.ctx, `${seller.baseUrl}/ok`, undefined, { taskId: "task-alpha" });
    assert.equal(r1.ok, true);
    assert.equal(r1.status, 200);
    assert.equal(typeof r1.latencyMs, "number");
    assert.equal(r1.taskId, "task-alpha");

    const r2 = await payingFetch(rt.ctx, `${seller.baseUrl}/flaky`, undefined, { taskId: "task-beta" });
    assert.equal(r2.ok, false);
    assert.equal(r2.status, 500);
    assert.equal(r2.costMicro, usd(0.04));

    const payments = rt.ledger.read().filter((e) => e.t === "payment");
    assert.equal(payments.length, 2);
    assert.equal(payments[0]!.httpStatus, 200);
    assert.equal(payments[0]!.taskId, "task-alpha");
    assert.equal(typeof payments[0]!.latencyMs, "number");
    assert.ok(payments[0]!.latencyMs! >= 0);

    assert.equal(payments[1]!.httpStatus, 500);
    assert.equal(payments[1]!.taskId, "task-beta");
  } finally {
    rt.stopHeartbeat?.();
    await seller.close();
  }
});

test("recordOutcome and MCP report_outcome pair verified spend with self-reported value", async () => {
  const dir = tmpDir();
  const rt = createAgent(dir);
  topUp(rt, 5);
  const seller = await startSeller(path.join(dir, "accounts.json"));
  try {
    const payRes = await handleToolCall({ runtime: rt }, "pay_fetch", {
      url: `${seller.baseUrl}/ok`,
      taskId: "deal-42",
    });
    assert.equal(payRes.isError, undefined);

    const outRes = await handleToolCall({ runtime: rt }, "report_outcome", {
      taskId: "deal-42",
      status: "succeeded",
      valueMicro: "200000",
      note: "enriched lead converted",
    });
    assert.equal(outRes.isError, undefined);
    const sc = outRes.structuredContent as Record<string, any>;
    assert.equal(sc.ok, true);
    assert.equal(sc.taskId, "deal-42");
    assert.equal(sc.status, "succeeded");
    assert.equal(sc.verifiedSpend.micro, usd(0.02).toString());
    assert.equal(sc.selfReportedValue.micro, "200000");

    const badStatus = await handleToolCall({ runtime: rt }, "report_outcome", {
      taskId: "deal-42",
      status: "bogus",
    });
    assert.equal(badStatus.isError, true);

    assert.throws(() => recordOutcome(rt, { taskId: "", status: "succeeded" }), /non-empty taskId/);
    assert.throws(() => recordOutcome(rt, { taskId: "x", status: "succeeded", valueMicro: -1 }), /non-negative/);
  } finally {
    rt.stopHeartbeat?.();
    await seller.close();
  }
});

test("computeTelemetry and dashboard /api/state expose Paid-2xx, median cost, upto savings, ROI, and chart series", async () => {
  const dir = tmpDir();
  const rt = createAgent(dir);
  topUp(rt, 10);
  const now = new Date().toISOString();
  rt.ledger.append({
    t: "payment",
    at: now,
    agent: rt.agentName,
    url: "https://api.example/a",
    host: "api.example",
    amountMicro: "10000",
    txHash: "0x1",
    balanceAfterMicro: "9990000",
    httpStatus: 200,
    latencyMs: 30,
    taskId: "t1",
  });
  rt.ledger.append({
    t: "payment",
    at: now,
    agent: rt.agentName,
    url: "https://api.example/b",
    host: "api.example",
    amountMicro: "30000",
    txHash: "0x2",
    balanceAfterMicro: "9960000",
    scheme: "upto",
    depositMicro: "100000",
    refundMicro: "70000",
    httpStatus: 200,
    latencyMs: 50,
    taskId: "t1",
  });
  rt.ledger.append({
    t: "payment",
    at: now,
    agent: rt.agentName,
    url: "https://api.example/c",
    host: "api.example",
    amountMicro: "50000",
    txHash: "0x3",
    balanceAfterMicro: "9910000",
    httpStatus: 500,
    latencyMs: 90,
    taskId: "t2",
  });
  recordOutcome(rt, { taskId: "t1", status: "succeeded", valueMicro: 400_000n, note: "won" });
  recordOutcome(rt, { taskId: "t2", status: "failed", valueMicro: 0n, note: "500 error" });

  const t = computeTelemetry(rt.ledger.read());
  assert.equal(t.paymentCount, 3);
  assert.equal(t.paid2xxCount, 2);
  assert.equal(t.httpStatusKnownCount, 3);
  assert.ok(Math.abs(t.paid2xxRate! - 2 / 3) < 1e-6);
  assert.equal(t.verifiedSpendMicro, "90000");
  assert.equal(t.medianCostMicro, "30000");
  assert.equal(t.medianLatencyMs, 50);
  assert.equal(t.uptoCount, 1);
  assert.equal(t.uptoSavingsMicro, "70000");
  assert.equal(t.outcomeCount, 2);
  assert.equal(t.outcomesByStatus.succeeded, 1);
  assert.equal(t.outcomesByStatus.failed, 1);
  assert.equal(t.selfReportedValueMicro, "400000");
  assert.equal(t.attributedSpendMicro, "90000");
  assert.ok(Math.abs(t.roiRatio! - 400_000 / 90_000) < 1e-6);
  assert.equal(t.series.length, 2);

  const { server, token } = await startDashboard(rt, 0);
  try {
    const port = (server.address() as { port: number }).port;
    const stateRes = await fetch(`http://127.0.0.1:${port}/api/state`, {
      headers: { "x-allowance-token": token },
    });
    assert.equal(stateRes.status, 200);
    const env = (await stateRes.json()) as { states: Record<string, { telemetry: ReturnType<typeof computeTelemetry> }> };
    assert.equal(env.states[rt.agentName]!.telemetry.uptoSavingsMicro, "70000");
    assert.equal(env.states[rt.agentName]!.telemetry.selfReportedValueMicro, "400000");

    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /id="telemetryChart"/);
    assert.match(html, /Self-reported value/);
    assert.match(html, /Verified spend/);
  } finally {
    rt.stopHeartbeat?.();
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("cloud heartbeat emits balanceMicro and remainingMicro and recordOutcome emits cloud outcome events", async () => {
  const events: Array<Record<string, any>> = [];
  const heartbeats: Array<Record<string, any>> = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url === "/v1/events") events.push(JSON.parse(raw));
      else if (req.url === "/v1/heartbeat") heartbeats.push(JSON.parse(raw));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const { port } = srv.address() as { port: number };
  const keyEnv = "WALLIE_CLOUD_TELEM_TEST";
  process.env[keyEnv] = "wk_test_telem12345";

  try {
    const dir = tmpDir();
    new NotifyStore(dir).save({ cloud: { enabled: true, url: `http://127.0.0.1:${port}`, keyEnv } });
    const rt = createAgent(dir);
    topUp(rt, 3);
    recordOutcome(rt, { taskId: "cloud-t1", status: "succeeded", valueMicro: 500_000n, note: "shipped" });

    const deadline = Date.now() + 3000;
    while ((heartbeats.length < 1 || events.length < 1) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    rt.stopHeartbeat?.();

    assert.ok(heartbeats.length >= 1, "heartbeat arrived");
    assert.equal(typeof heartbeats[0]!.remainingMicro, "string");
    assert.equal(typeof heartbeats[0]!.balanceMicro, "string");
    assert.equal(heartbeats[0]!.escrowedMicro, "0");

    const oc = events.find((e) => e.kind === "outcome");
    assert.ok(oc, "outcome event arrived");
    assert.equal(oc.data.taskId, "cloud-t1");
    assert.equal(oc.data.status, "succeeded");
    assert.equal(oc.data.valueMicro, "500000");

    const liveDir = tmpDir();
    new NotifyStore(liveDir, "evm-live").save({ cloud: { enabled: true, url: `http://127.0.0.1:${port}`, keyEnv } });
    const live = await createLiveAgent({
      stateDir: liveDir,
      agentName: "evm-live",
      privateKey: KEY,
      network: "base-sepolia",
      checkOnChainBalance: false,
    });
    const d2 = Date.now() + 3000;
    while (!heartbeats.some((h) => h.agent === "evm-live") && Date.now() < d2) {
      await new Promise((r) => setTimeout(r, 25));
    }
    live.stopHeartbeat?.();
    const liveHb = heartbeats.find((h) => h.agent === "evm-live");
    assert.ok(liveHb, "live agent heartbeat arrived");
    assert.equal(liveHb.remainingMicro, "0");
    assert.equal(liveHb.escrowedMicro, "0");
  } finally {
    delete process.env[keyEnv];
    await new Promise<void>((r) => srv.close(() => r()));
  }
});

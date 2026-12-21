import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getBase58Decoder } from "@solana/kit";
import { createLiveAgent, NETWORKS } from "../src/live.ts";
import {
  assertValidEnvName,
  defaultAgentKeyEnv,
  readMode,
  resolveAgentKey,
  writeMode,
} from "../src/mode.ts";
import { createAgent, allowanceRemaining, listAgents } from "../src/wallet.ts";
import { fundAgent, sweepAgent, TreasuryError } from "../src/treasury.ts";
import { resolveBinding } from "../src/mcp.ts";
import { ChannelStore } from "../src/channels.ts";
import { usd } from "../src/money.ts";

const CLI = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
const TREASURY_KEY = "0x" + "11".repeat(32);
const TREASURY_ADDR = "0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A";
const ALPHA_KEY = "0x" + "22".repeat(32);
const ALPHA_ADDR = "0x1563915e194D8CfBA1943570603F7606A3115508";
const BETA_KEY = "0x" + "33".repeat(32);
const BETA_ADDR = "0x5CbDd86a2FA8Dc4bDdd8a8f69dBa48572EeC07FB";

const TMP_DIRS: string[] = [];

function tmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "allowance-subwallet-"));
  TMP_DIRS.push(dir);
  return dir;
}

after(() => {
  for (const dir of TMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

function readAll(dir: string): string {
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((d) => d.isFile())
    .map((d) => fs.readFileSync(path.join(d.parentPath ?? dir, d.name), "utf8"))
    .join("\n");
}

function runCli(
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("node", [CLI, ...args], {
      env: { ...process.env, AGENT_PRIVATE_KEY: undefined, TREASURY_PRIVATE_KEY: undefined, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function hexWord(v: bigint): string {
  return "0x" + v.toString(16).padStart(64, "0");
}

interface MockEvmRpcOpts {
  usdcBalances: Record<string, bigint>;
  ethBalances: Record<string, bigint>;
  gasPriceWei?: bigint;
  estimateGas?: bigint;
}

async function startMockEvmRpc(opts: MockEvmRpcOpts): Promise<{
  url: string;
  sentRawTxs: string[];
  methods: string[];
  close(): Promise<void>;
}> {
  const sentRawTxs: string[] = [];
  const methods: string[] = [];
  const usdcMap = new Map(Object.entries(opts.usdcBalances).map(([k, v]) => [k.toLowerCase(), v]));
  const ethMap = new Map(Object.entries(opts.ethBalances).map(([k, v]) => [k.toLowerCase(), v]));
  const gasPrice = opts.gasPriceWei ?? 1_000_000_000n;
  const estGas = opts.estimateGas ?? 60_000n;

  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as { id: number; method: string; params?: unknown[] };
      methods.push(body.method);
      const reply = (result: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
      };
      if (body.method === "eth_call") {
        const [{ data }] = body.params as [{ to: string; data: string }];
        const owner = ("0x" + data.slice(-40)).toLowerCase();
        reply(hexWord(usdcMap.get(owner) ?? 0n));
      } else if (body.method === "eth_getBalance") {
        const [addr] = body.params as [string];
        reply("0x" + (ethMap.get(addr.toLowerCase()) ?? 0n).toString(16));
      } else if (body.method === "eth_gasPrice") {
        reply("0x" + gasPrice.toString(16));
      } else if (body.method === "eth_estimateGas") {
        reply("0x" + estGas.toString(16));
      } else if (body.method === "eth_getTransactionCount") {
        reply("0x1");
      } else if (body.method === "eth_sendRawTransaction") {
        const [tx] = body.params as [string];
        sentRawTxs.push(tx);
        const hash = "0x" + crypto.createHash("sha256").update(tx).digest("hex");
        reply(hash);
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { message: `unexpected ${body.method}` } }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const { port } = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${port}`,
    sentRawTxs,
    methods,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

function solKeyJson(): string {
  const { privateKey } = crypto.generateKeyPairSync("ed25519");
  const pkcs8 = privateKey.export({ format: "der", type: "pkcs8" }) as Buffer;
  const seed = pkcs8.subarray(pkcs8.length - 32);
  const spki = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" }) as Buffer;
  const pub = spki.subarray(spki.length - 32);
  return JSON.stringify(Array.from(Buffer.concat([seed, pub])));
}

test("per-agent live sub-wallets isolate addresses and key env refs without writing keys to disk", async () => {
  const dir = tmpDir();
  const alpha = await createLiveAgent({
    stateDir: dir,
    agentName: "alpha",
    privateKey: ALPHA_KEY,
    network: "base-sepolia",
    checkOnChainBalance: false,
  });
  const beta = await createLiveAgent({
    stateDir: dir,
    agentName: "beta",
    privateKey: BETA_KEY,
    keyEnv: "CUSTOM_BETA_KEY",
    network: "base-sepolia",
    checkOnChainBalance: false,
  });

  try {
    assert.equal(alpha.address, ALPHA_ADDR);
    assert.equal(beta.address, BETA_ADDR);
    assert.equal(alpha.keyEnv, "AGENT_PRIVATE_KEY_ALPHA");
    assert.equal(beta.keyEnv, "CUSTOM_BETA_KEY");

    const modeAlpha = readMode(dir, "alpha");
    const modeBeta = readMode(dir, "beta");
    const modeGamma = readMode(dir, "gamma");
    assert.equal(modeAlpha.mode, "live");
    assert.equal(modeAlpha.address, ALPHA_ADDR);
    assert.equal(modeAlpha.keyEnv, "AGENT_PRIVATE_KEY_ALPHA");
    assert.equal(modeBeta.mode, "live");
    assert.equal(modeBeta.address, BETA_ADDR);
    assert.equal(modeBeta.keyEnv, "CUSTOM_BETA_KEY");
    assert.equal(modeGamma.mode, "practice", "uninitialized agent stays isolated from alpha/beta");

    const rtAlpha = createAgent(dir, "alpha");
    const rtBeta = createAgent(dir, "beta");
    const rtGamma = createAgent(dir, "gamma");
    rtAlpha.stopHeartbeat?.();
    rtBeta.stopHeartbeat?.();
    rtGamma.stopHeartbeat?.();

    assert.equal(rtAlpha.mode, "live");
    assert.equal(rtAlpha.address, ALPHA_ADDR);
    assert.equal(rtBeta.mode, "live");
    assert.equal(rtBeta.address, BETA_ADDR);
    assert.equal(rtGamma.mode, "practice");
    assert.notEqual(rtGamma.address, ALPHA_ADDR);

    assert.deepEqual(listAgents(dir), ["alpha", "beta"]);

    const disk = readAll(dir);
    assert.ok(!disk.includes(ALPHA_KEY.slice(2)));
    assert.ok(!disk.includes(BETA_KEY.slice(2)));
  } finally {
    alpha.stopHeartbeat?.();
    beta.stopHeartbeat?.();
  }
});

test("legacy single-wallet mode.json remains backward compatible for createAgent and MCP resolveBinding", async () => {
  const dir = tmpDir();
  writeMode(dir, { mode: "live", network: "base-sepolia", address: ALPHA_ADDR, rpcUrl: "http://127.0.0.1:1" });

  const mode = readMode(dir, "writer-agent");
  assert.equal(mode.mode, "live");
  assert.equal(mode.address, ALPHA_ADDR);
  assert.equal(mode.keyEnv, "AGENT_PRIVATE_KEY");

  const rt = createAgent(dir, "writer-agent");
  rt.stopHeartbeat?.();
  assert.equal(rt.mode, "live");
  assert.equal(rt.address, ALPHA_ADDR);

  const prev = process.env.AGENT_PRIVATE_KEY;
  process.env.AGENT_PRIVATE_KEY = ALPHA_KEY;
  try {
    const binding = await resolveBinding({ stateDir: dir, agentName: "writer-agent" });
    binding.runtime.stopHeartbeat?.();
    assert.equal(binding.runtime.mode, "live");
    assert.equal(binding.runtime.address, ALPHA_ADDR);
  } finally {
    if (prev === undefined) delete process.env.AGENT_PRIVATE_KEY;
    else process.env.AGENT_PRIVATE_KEY = prev;
  }
});

test("assertValidEnvName rejects raw private key values and resolveAgentKey respects per-agent keyEnv", async () => {
  assert.throws(() => assertValidEnvName(ALPHA_KEY), /environment variable name/);
  assert.equal(defaultAgentKeyEnv("research-agent"), "AGENT_PRIVATE_KEY");
  assert.equal(defaultAgentKeyEnv("market-maker-1"), "AGENT_PRIVATE_KEY_MARKET_MAKER_1");

  const dir = tmpDir();
  const beta = await createLiveAgent({
    stateDir: dir,
    agentName: "beta",
    privateKey: BETA_KEY,
    keyEnv: "BETA_SIGNER_KEY",
    network: "base-sepolia",
    checkOnChainBalance: false,
  });
  beta.stopHeartbeat?.();

  const missing = resolveAgentKey(dir, "beta", { AGENT_PRIVATE_KEY: ALPHA_KEY });
  assert.equal(missing.keyEnv, "BETA_SIGNER_KEY");
  assert.equal(missing.privateKey, undefined, "must not fall back to global key when agent keyEnv is pinned");

  const hit = resolveAgentKey(dir, "beta", { BETA_SIGNER_KEY: BETA_KEY });
  assert.equal(hit.privateKey, BETA_KEY);

  await assert.rejects(
    () => resolveBinding({ stateDir: dir, agentName: "beta" }),
    /BETA_SIGNER_KEY/,
  );
});

test("live EVM fund moves USDC from Treasury, syncs allowance ceiling, and never writes Treasury key to disk", async () => {
  const dir = tmpDir();
  const rpc = await startMockEvmRpc({
    usdcBalances: { [TREASURY_ADDR]: usd(100), [ALPHA_ADDR]: 0n },
    ethBalances: { [TREASURY_ADDR]: 10_000_000_000_000_000n },
  });
  try {
    const alpha = await createLiveAgent({
      stateDir: dir,
      agentName: "alpha",
      privateKey: ALPHA_KEY,
      network: "base-sepolia",
      rpcUrl: rpc.url,
      checkOnChainBalance: false,
    });
    alpha.stopHeartbeat?.();

    const funded = await fundAgent({
      stateDir: dir,
      agentName: "alpha",
      amountUsd: 12.5,
      treasuryPrivateKey: TREASURY_KEY,
      rpcUrl: rpc.url,
    });
    assert.equal(funded.mode, "live");
    assert.equal(funded.from, TREASURY_ADDR);
    assert.equal(funded.to, ALPHA_ADDR);
    assert.equal(funded.amountMicro, usd(12.5));
    assert.equal(funded.totalBudgetUsd, 12.5, "totalBudgetUsd ceiling raised to match funded amount");
    assert.equal(funded.remainingMicro, usd(12.5));
    assert.equal(rpc.sentRawTxs.length, 1);

    const disk = readAll(dir);
    assert.ok(!disk.includes(TREASURY_KEY.slice(2)), "treasury key must never be persisted");
    assert.equal(readMode(dir, "alpha").treasuryAddress, TREASURY_ADDR);
  } finally {
    await rpc.close();
  }
});

test("live EVM fund rejects when Treasury lacks gas ETH without mutating ledger or ceiling", async () => {
  const dir = tmpDir();
  const rpc = await startMockEvmRpc({
    usdcBalances: { [TREASURY_ADDR]: usd(100) },
    ethBalances: { [TREASURY_ADDR]: 0n },
  });
  try {
    const alpha = await createLiveAgent({
      stateDir: dir,
      agentName: "alpha",
      privateKey: ALPHA_KEY,
      network: "base-sepolia",
      rpcUrl: rpc.url,
      checkOnChainBalance: false,
    });
    alpha.stopHeartbeat?.();

    await assert.rejects(
      () =>
        fundAgent({
          stateDir: dir,
          agentName: "alpha",
          amountUsd: 10,
          treasuryPrivateKey: TREASURY_KEY,
          rpcUrl: rpc.url,
        }),
      (err: unknown) => err instanceof TreasuryError && err.code === "insufficient_gas",
    );
    assert.equal(rpc.sentRawTxs.length, 0);
    assert.equal(alpha.ledger.read().length, 0, "failed gas check must leave ledger untouched");
    assert.equal(alpha.policy().totalBudgetUsd, 5, "ceiling must stay untouched on failure");
  } finally {
    await rpc.close();
  }
});

test("live EVM sweep relays gasless EIP-3009 transferWithAuthorization when agent sub-wallet has 0 ETH", async () => {
  const dir = tmpDir();
  const rpc = await startMockEvmRpc({
    usdcBalances: { [TREASURY_ADDR]: usd(50), [ALPHA_ADDR]: usd(10) },
    ethBalances: { [TREASURY_ADDR]: 10_000_000_000_000_000n, [ALPHA_ADDR]: 0n },
  });
  try {
    const alpha = await createLiveAgent({
      stateDir: dir,
      agentName: "alpha",
      privateKey: ALPHA_KEY,
      network: "base-sepolia",
      rpcUrl: rpc.url,
      checkOnChainBalance: false,
    });
    alpha.stopHeartbeat?.();

    await fundAgent({
      stateDir: dir,
      agentName: "alpha",
      amountUsd: 10,
      treasuryPrivateKey: TREASURY_KEY,
      rpcUrl: rpc.url,
    });

    const swept = await sweepAgent({
      stateDir: dir,
      agentName: "alpha",
      amountUsd: 4,
      agentPrivateKey: ALPHA_KEY,
      treasuryPrivateKey: TREASURY_KEY,
      rpcUrl: rpc.url,
    });
    assert.equal(swept.relayedByTreasury, true, "0-ETH sub-wallet falls back to Treasury-relayed EIP-3009 sweep");
    assert.equal(swept.amountMicro, usd(4));
    assert.equal(swept.remainingMicro, usd(6));
    assert.equal(swept.totalBudgetUsd, 6, "ceiling lowered atomically after sweep");

    const sweepAll = await sweepAgent({
      stateDir: dir,
      agentName: "alpha",
      amountUsd: "all",
      agentPrivateKey: ALPHA_KEY,
      treasuryPrivateKey: TREASURY_KEY,
      rpcUrl: rpc.url,
      readBalance: async () => usd(6),
    });
    assert.equal(sweepAll.amountMicro, usd(6));
    assert.equal(sweepAll.remainingMicro, 0n);
    assert.equal(sweepAll.totalBudgetUsd, 0);
  } finally {
    await rpc.close();
  }
});

test("live EVM sweep fails cleanly with insufficient_gas when agent has 0 ETH and no Treasury key is set", async () => {
  const dir = tmpDir();
  const rpc = await startMockEvmRpc({
    usdcBalances: { [ALPHA_ADDR]: usd(5) },
    ethBalances: { [ALPHA_ADDR]: 0n },
  });
  try {
    const alpha = await createLiveAgent({
      stateDir: dir,
      agentName: "alpha",
      privateKey: ALPHA_KEY,
      network: "base-sepolia",
      rpcUrl: rpc.url,
      checkOnChainBalance: false,
    });
    alpha.stopHeartbeat?.();

    await assert.rejects(
      () =>
        sweepAgent({
          stateDir: dir,
          agentName: "alpha",
          amountUsd: 2,
          toAddress: TREASURY_ADDR,
          agentPrivateKey: ALPHA_KEY,
          rpcUrl: rpc.url,
          env: {},
        }),
      (err: unknown) => err instanceof TreasuryError && err.code === "insufficient_gas",
    );
    assert.equal(rpc.sentRawTxs.length, 0);
  } finally {
    await rpc.close();
  }
});

test("fund refuses same_wallet and Solana fund checks SOL lamports gas pre-flight", async () => {
  const dir = tmpDir();
  const alpha = await createLiveAgent({
    stateDir: dir,
    agentName: "alpha",
    privateKey: ALPHA_KEY,
    network: "base-sepolia",
    checkOnChainBalance: false,
  });
  alpha.stopHeartbeat?.();

  await assert.rejects(
    () =>
      fundAgent({
        stateDir: dir,
        agentName: "alpha",
        amountUsd: 1,
        treasuryPrivateKey: ALPHA_KEY,
      }),
    (err: unknown) => err instanceof TreasuryError && err.code === "same_wallet",
  );

  const solDir = tmpDir();
  const solAgentKey = solKeyJson();
  const solTreasuryKey = solKeyJson();
  const solRpc = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as { id: number; method: string };
      res.writeHead(200, { "Content-Type": "application/json" });
      if (body.method === "getTokenAccountsByOwner") {
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { value: [{ account: { data: { parsed: { info: { tokenAmount: { amount: "5000000" } } } } } }] },
          }),
        );
      } else if (body.method === "getBalance") {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result: { value: 0 } }));
      } else {
        res.end(JSON.stringify({ jsonrpc: "2.0", id: body.id, error: { message: "unexpected" } }));
      }
    });
  });
  await new Promise<void>((r) => solRpc.listen(0, "127.0.0.1", () => r()));
  const { port } = solRpc.address() as { port: number };
  try {
    const solAgent = await createLiveAgent({
      stateDir: solDir,
      agentName: "sol-sub",
      privateKey: solAgentKey,
      network: "solana-devnet",
      rpcUrl: `http://127.0.0.1:${port}`,
      checkOnChainBalance: false,
    });
    solAgent.stopHeartbeat?.();

    await assert.rejects(
      () =>
        fundAgent({
          stateDir: solDir,
          agentName: "sol-sub",
          amountUsd: 1,
          treasuryPrivateKey: solTreasuryKey,
          rpcUrl: `http://127.0.0.1:${port}`,
        }),
      (err: unknown) => err instanceof TreasuryError && err.code === "insufficient_gas",
    );
  } finally {
    await new Promise<void>((r) => solRpc.close(() => r()));
  }
});

test("sweep refuses encumbered escrow funds and CLI fund/sweep round-trip cleanly", async () => {
  const dir = tmpDir();
  const fundRes = await runCli(["fund", "8.00", "--agent", "worker-a", "--state", dir, "--json"]);
  assert.equal(fundRes.code, 0, fundRes.stderr);
  const fundedJson = JSON.parse(fundRes.stdout) as { amountMicro: string; totalBudgetUsd: number };
  assert.equal(fundedJson.amountMicro, usd(8).toString());
  assert.equal(fundedJson.totalBudgetUsd, 8);

  new ChannelStore(dir).add({
    channelId: getBase58Decoder().decode(new Uint8Array(32).fill(9)),
    agent: "worker-a",
    url: "https://seller.example/meter",
    host: "seller.example",
    network: "solana-devnet",
    depositMicro: usd(5),
    withdrawDelay: 900,
  });

  await assert.rejects(
    () => sweepAgent({ stateDir: dir, agentName: "worker-a", amountUsd: 4 }),
    (err: unknown) => err instanceof TreasuryError && err.code === "funds_encumbered",
  );

  const sweepRes = await runCli(["sweep", "all", "--agent", "worker-a", "--state", dir, "--json"]);
  assert.equal(sweepRes.code, 0, sweepRes.stderr);
  const sweptJson = JSON.parse(sweepRes.stdout) as { amountMicro: string; remainingMicro: string };
  assert.equal(sweptJson.amountMicro, usd(3).toString(), "sweep all leaves encumbered $5 untouched and returns $3");
  assert.equal(sweptJson.remainingMicro, "0");

  const rt = createAgent(dir, "worker-a");
  rt.stopHeartbeat?.();
  assert.equal(allowanceRemaining(rt), 0n);
});

test("CLI init --live with per-agent --key-env binds isolated wallets", async () => {
  const dir = tmpDir();
  const r1 = await runCli(
    ["init", "--live", "--agent", "alpha", "--key-env", "ALPHA_KEY", "--network", "base-sepolia", "--state", dir],
    { ALPHA_KEY },
  );
  assert.equal(r1.code, 0, r1.stderr);
  assert.match(r1.stdout, new RegExp(ALPHA_ADDR));
  assert.match(r1.stdout, /ALPHA_KEY/);

  const r2 = await runCli(
    ["init", "--live", "--agent", "beta", "--key-env", "BETA_KEY", "--network", "base-sepolia", "--state", dir],
    { BETA_KEY },
  );
  assert.equal(r2.code, 0, r2.stderr);
  assert.match(r2.stdout, new RegExp(BETA_ADDR));

  const docFail = await runCli(["doctor", "--agent", "beta", "--state", dir], { ALPHA_KEY });
  assert.equal(docFail.code, 1);
  assert.match(docFail.stdout, /BETA_KEY is not set/);

  const docOk = await runCli(["doctor", "--agent", "beta", "--state", dir], { BETA_KEY });
  assert.equal(docOk.code, 0, docOk.stdout);
  assert.match(docOk.stdout, /BETA_KEY is set/);
});

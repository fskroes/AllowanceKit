import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { discoverSurfaces } from "../scripts/verifylib/coverage.ts";
import { scrubbedEnv } from "../scripts/verifylib/env.ts";
import { TOOL_DEFINITIONS } from "../src/mcp.ts";
import { RULE_LABELS } from "../src/policy.ts";
import * as types from "../src/types.ts";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function readJson<T>(rel: string): T {
  return JSON.parse(fs.readFileSync(path.join(REPO_ROOT, rel), "utf8")) as T;
}

function readText(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), "utf8");
}

function listFiles(relDir: string, ext: string): string[] {
  const dir = path.join(REPO_ROOT, relDir);
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith(ext))
    .map((d) => path.join(relDir, d.name))
    .sort();
}

test("allowance-kit keeps zero runtime dependencies and marks all peerDependencies optional", () => {
  const pkg = readJson<{
    dependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    peerDependenciesMeta?: Record<string, { optional?: boolean }>;
  }>("package.json");

  assert.deepEqual(Object.keys(pkg.dependencies ?? {}), [], "package.json must have zero runtime dependencies");

  const peers = Object.keys(pkg.peerDependencies ?? {});
  assert.ok(peers.length > 0, "expected optional peerDependencies");
  for (const peer of peers) {
    assert.equal(
      pkg.peerDependenciesMeta?.[peer]?.optional,
      true,
      `peerDependency '${peer}' must be marked optional in peerDependenciesMeta`,
    );
  }
});

test("src/*.ts never statically value-imports optional peer dependencies", () => {
  const pkg = readJson<{ peerDependencies?: Record<string, string> }>("package.json");
  const peers = Object.keys(pkg.peerDependencies ?? {});
  const offenders: string[] = [];

  for (const rel of listFiles("src", ".ts")) {
    const lines = readText(rel).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^\s*import\s+type\b/.test(line)) continue;
      const m = line.match(/^\s*import\b.*\bfrom\s+["']([^"']+)["']/);
      if (!m) continue;
      const spec = m[1]!;
      if (peers.some((peer) => spec === peer || spec.startsWith(`${peer}/`))) {
        offenders.push(`${rel}:${i + 1} statically imports '${spec}'`);
      }
    }
  }

  assert.deepEqual(offenders, [], `optional peers must be lazy-imported via await import():\n${offenders.join("\n")}`);
});

test("workspace packages, MCP manifest, and SECURITY.md match root package.json version", () => {
  const root = readJson<{ version: string }>("package.json");
  const wallie = readJson<{ version: string; dependencies?: Record<string, string> }>("packages/wallie/package.json");
  const mcp = readJson<{ version: string; description: string; dependencies?: Record<string, string> }>(
    "packages/wallie-mcp/package.json",
  );
  const server = readJson<{ version: string; packages?: Array<{ version?: string }> }>("packages/wallie-mcp/server.json");

  assert.equal(wallie.version, root.version);
  assert.equal(wallie.dependencies?.["allowance-kit"], `^${root.version}`);
  assert.equal(mcp.version, root.version);
  assert.equal(mcp.dependencies?.["allowance-kit"], `^${root.version}`);
  assert.equal(server.version, root.version);
  assert.equal(server.packages?.[0]?.version, root.version);

  const [major, minor] = root.version.split(".");
  const security = readText("SECURITY.md");
  assert.ok(
    security.includes(`${major}.${minor}.x`),
    `SECURITY.md supported versions table must list ${major}.${minor}.x`,
  );
});

test("public READMEs list every MCP tool and never hardcode stale tool counts", () => {
  const toolNames = TOOL_DEFINITIONS.map((t) => t.name);
  assert.ok(toolNames.length > 0);
  const wrongCountRe = /\b(five|5)\s+(?:stdio\s+)?tools\b/i;

  for (const rel of ["README.md", "packages/wallie-mcp/README.md"]) {
    const text = readText(rel);
    for (const name of toolNames) {
      assert.ok(text.includes(`\`${name}\``) || text.includes(`${name}(`), `${rel} is missing MCP tool '${name}'`);
    }
    if (toolNames.length !== 5) {
      assert.equal(wrongCountRe.test(text), false, `${rel} hardcodes stale 5-tool count (actual: ${toolNames.length})`);
    }
  }

  const mcpPkg = readJson<{ description: string }>("packages/wallie-mcp/package.json");
  if (toolNames.length !== 5) {
    assert.equal(wrongCountRe.test(mcpPkg.description), false, "packages/wallie-mcp/package.json hardcodes stale 5-tool count");
  }
});

function walkMarkdownFiles(dir: string, relBase = ""): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === ".git" || entry.name === "node_modules" || entry.name === "dist") continue;
    const rel = relBase ? path.join(relBase, entry.name) : entry.name;
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkMarkdownFiles(abs, rel));
    else if (entry.isFile() && entry.name.endsWith(".md")) out.push(rel);
  }
  return out.sort();
}

test("all markdown files in the repository contain no broken local relative links", () => {
  const files = walkMarkdownFiles(REPO_ROOT);
  assert.ok(files.length > 0);
  const broken: string[] = [];
  const linkRe = /!?\[[^\]]*\]\(([^)]+)\)/g;

  for (const rel of files) {
    const abs = path.join(REPO_ROOT, rel);
    const text = fs.readFileSync(abs, "utf8");
    for (const m of text.matchAll(linkRe)) {
      const raw = (m[1] ?? "").trim().split(/\s+/)[0] ?? "";
      if (!raw || raw.startsWith("#") || /^[a-z]+:/i.test(raw)) continue;
      const target = raw.split("#")[0]!;
      if (!target) continue;
      const resolved = path.resolve(path.dirname(abs), target);
      if (!fs.existsSync(resolved)) {
        broken.push(`${rel} -> ${raw}`);
      }
    }
  }

  assert.deepEqual(broken, [], `broken local links:\n${broken.join("\n")}`);
});

test("only src/payer.ts parses payment-required headers and only policy/wallet evaluate rails", () => {
  const parserOffenders: string[] = [];
  const policyOffenders: string[] = [];

  for (const rel of listFiles("src", ".ts")) {
    const text = readText(rel);
    if (rel !== "src/payer.ts" && /headers\.get\(\s*["']payment-required["']\s*\)/i.test(text)) {
      parserOffenders.push(rel);
    }
    if (rel !== "src/policy.ts" && rel !== "src/wallet.ts" && /\bevaluatePolicy\s*\(/.test(text)) {
      policyOffenders.push(rel);
    }
  }

  assert.deepEqual(
    parserOffenders,
    [],
    `use shared parsePaymentChallenge from src/payer.ts instead of duplicating header parsing: ${parserOffenders.join(", ")}`,
  );
  assert.deepEqual(
    policyOffenders,
    [],
    `route policy evaluation through src/wallet.ts instead of calling evaluatePolicy directly: ${policyOffenders.join(", ")}`,
  );
});

test("dashboard HTML and src/ contain zero unsafe DOM sinks", () => {
  const files = [...listFiles("public", ".html"), ...listFiles("src", ".ts")];
  const sinkRe = /\.(innerHTML|outerHTML)\b|\binsertAdjacentHTML\s*\(|\bdocument\.write\s*\(/;
  const offenders: string[] = [];

  for (const rel of files) {
    const lines = readText(rel).split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      if (sinkRe.test(lines[i]!)) {
        offenders.push(`${rel}:${i + 1}: ${lines[i]!.trim()}`);
      }
    }
  }

  assert.deepEqual(offenders, [], `unsafe DOM sink found:\n${offenders.join("\n")}`);
});

test("RULE_LABELS provides plain-English labels for every PolicyRule", () => {
  const entries = Object.entries(RULE_LABELS);
  assert.ok(entries.length >= 9);
  for (const [rule, label] of entries) {
    assert.ok(typeof label === "string" && label.trim().length > 0, `empty label for ${rule}`);
    assert.notEqual(label.trim(), rule, `label for ${rule} must be plain English, not raw enum key`);
  }
});

test("types.ts keeps x402 v1/v2 wire helpers exported", () => {
  for (const fn of ["offerAmount", "offerPayTo", "offerAsset", "flatAmount", "payerOf", "payeeOf"] as const) {
    assert.equal(typeof types[fn], "function", `src/types.ts must export ${fn}`);
  }
});

test("dashboard binds loopback by default and gates every /api/* route on authorized(req)", () => {
  const src = readText("src/dashboard-server.ts");
  assert.ok(src.includes('"127.0.0.1"'), "dashboard must bind 127.0.0.1 loopback");

  const { dashboardRoutes } = discoverSurfaces(REPO_ROOT);
  const apiRoutes = dashboardRoutes.filter((r) => r.startsWith("/api/"));
  assert.ok(apiRoutes.length > 0);

  for (const route of apiRoutes) {
    const idx = src.indexOf(`url === "${route}"`);
    assert.notEqual(idx, -1, `cannot locate handler for ${route}`);
    const snippet = src.slice(idx, idx + 400);
    assert.ok(snippet.includes("authorized(req)"), `dashboard route ${route} must call authorized(req)`);
  }
});

test("verify scrubbedEnv strips all wallet, facilitator, cloud, and alert secret variables", () => {
  const secretNames = [
    "AGENT_PRIVATE_KEY",
    "SELLER_FEE_PAYER_KEY",
    "SELLER_AUTHORIZER_KEY",
    "TREASURY_PRIVATE_KEY",
    "WALLIE_CLOUD_KEY",
    "CDP_API_KEY_SECRET",
    "RESEND_API_KEY",
    "POSTMARK_API_TOKEN",
    "TWILIO_AUTH_TOKEN",
    "CUSTOM_SECRET",
  ];
  const saved: Record<string, string | undefined> = {};
  for (const name of secretNames) {
    saved[name] = process.env[name];
    process.env[name] = "test-secret-value";
  }
  try {
    const env = scrubbedEnv();
    for (const name of secretNames) {
      assert.equal(Object.prototype.hasOwnProperty.call(env, name), false, `scrubbedEnv leaked ${name}`);
    }
  } finally {
    for (const name of secretNames) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  }
});

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ALLOWED_ENV = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|TERM|LANG|LC_[A-Z0-9_.-]+|NODE_OPTIONS|TZ|SSL_CERT_FILE)$/;
const SENSITIVE_ENV = /(AGENT_PRIVATE_KEY|SELLER_PRIVATE_KEY|SOLANA|CDP_|STRIPE|RESEND|POSTMARK|TWILIO|WALLIE|ANTHROPIC|CLAUDE|OPENAI|SECRET|TOKEN|KEY|PASSWORD|CREDENTIAL|GH_|GITHUB_|DATABASE)/i;
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export function scrubbedEnv(extra: Record<string, string> = {}): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of Object.keys(process.env)) {
    const val = process.env[key];
    if (val !== undefined && ALLOWED_ENV.test(key) && !SENSITIVE_ENV.test(key)) {
      out[key] = val;
    }
  }
  return { ...out, ...extra };
}

export function validateLocalUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`invalid --url: ${raw}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`--url must use http or https: ${raw}`);
  }
  if (!LOCAL_HOSTS.has(parsed.hostname)) {
    throw new Error(`--url must target localhost or 127.0.0.1, got ${parsed.hostname}`);
  }
  return parsed.origin;
}

export function resolveArtifactsDir(explicit: string | null, repoRoot: string, prefix: string): string {
  const shared = new Set([
    path.resolve("/"),
    path.resolve(os.homedir()),
    path.resolve(os.tmpdir()),
    path.resolve("/tmp"),
  ]);
  const rootReal = fs.realpathSync(repoRoot);
  const stamp = new Date().toISOString().replace(/[-:T.Z]/g, "").slice(0, 14);
  const target = explicit ? path.resolve(explicit) : path.join(os.tmpdir(), `${prefix}-${stamp}-${process.pid}`);
  const normalized = path.resolve(target);
  if (shared.has(normalized)) {
    throw new Error(`--out cannot be a shared folder: ${normalized}`);
  }
  if (normalized === rootReal || normalized.startsWith(rootReal + path.sep)) {
    throw new Error(`--out must be outside the repository: ${normalized}`);
  }
  if (rootReal.startsWith(normalized + path.sep)) {
    throw new Error(`--out cannot be a parent of the repository: ${normalized}`);
  }
  fs.mkdirSync(normalized, { recursive: true });
  return fs.realpathSync(normalized);
}

export interface CheckRow {
  event: "check";
  name: string;
  ok: boolean;
  status: "pass" | "fail" | "skip";
  skipped?: boolean;
  layer?: string;
  detail?: unknown;
  problems?: string[];
}

export interface SummaryRow {
  event: "summary";
  pass: boolean;
  checks: number;
  passed: number;
  failed: string[];
  skipped: string[];
  seconds: number;
  artifacts: string;
  summary: string;
}

export function createReporter(
  mode: string,
  artifactsDir: string,
  write: (line: string) => void = (line) => { process.stdout.write(line); },
) {
  const checks: CheckRow[] = [];
  const startedAt = Date.now();

  function emit(obj: CheckRow | SummaryRow): void {
    write(JSON.stringify(obj) + "\n");
  }

  function record(
    name: string,
    ok: boolean,
    opts: { skipped?: boolean; layer?: string; detail?: unknown; problems?: string[] } = {},
  ): CheckRow {
    const skipped = Boolean(opts.skipped);
    const status = skipped ? "skip" : ok ? "pass" : "fail";
    const row: CheckRow = { event: "check", name, ok: skipped ? true : Boolean(ok), status };
    if (skipped) row.skipped = true;
    if (opts.layer) row.layer = opts.layer;
    if (opts.detail !== undefined) row.detail = opts.detail;
    if (opts.problems && opts.problems.length) row.problems = opts.problems;
    checks.push(row);
    emit(row);
    return row;
  }

  function buildSummary(): SummaryRow {
    const failed = checks.filter((c) => c.status === "fail").map((c) => c.name);
    const skipped = checks.filter((c) => c.status === "skip").map((c) => c.name);
    const nonCoverageRan = checks.some(
      (c) => c.name !== "coverage" && !c.name.startsWith("coverage:") && c.status !== "skip",
    );
    const anyRan = checks.some((c) => c.status !== "skip");
    const pass = failed.length === 0 && anyRan && nonCoverageRan;
    const passed = checks.filter((c) => c.status === "pass").length;
    const seconds = Math.round((Date.now() - startedAt) / 100) / 10;
    let text = `verify ${mode} ${pass ? "PASS" : "FAIL"} ${passed}/${checks.length} checks`;
    if (failed.length) text += `, failed: ${failed.join(", ")}`;
    if (skipped.length) text += `, skipped: ${skipped.join(", ")}`;
    return {
      event: "summary",
      pass,
      checks: checks.length,
      passed,
      failed,
      skipped,
      seconds,
      artifacts: artifactsDir,
      summary: text,
    };
  }

  function finalize(): number {
    const summary = buildSummary();
    fs.writeFileSync(
      path.join(artifactsDir, "summary.json"),
      JSON.stringify({ summary, checks }, null, 2) + "\n",
      "utf8",
    );
    emit(summary);
    return summary.pass ? 0 : 1;
  }

  return { checks, record, buildSummary, finalize };
}

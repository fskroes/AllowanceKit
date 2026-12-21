import fs from "node:fs";
import path from "node:path";
import { fmtUsd, usd } from "./money.ts";

export type PolicyRule =
  | "kill_switch"
  | "host_not_allowlisted"
  | "host_blocked"
  | "per_call_cap"
  | "velocity_circuit_breaker"
  | "budget_exhausted"
  | "insufficient_funds"
  | "human_approval_required"
  | "settlement_rejected";

export const RULE_LABELS: Record<PolicyRule, string> = {
  kill_switch: "Spending paused by you",
  host_not_allowlisted: "Site not on your approved list",
  host_blocked: "Site on your blocked list",
  per_call_cap: "Over your per-payment limit",
  velocity_circuit_breaker: "Too much, too fast",
  budget_exhausted: "Allowance used up",
  insufficient_funds: "Wallet is short of real funds",
  human_approval_required: "Waiting for your approval",
  settlement_rejected: "Payment refused by the seller",
};

export interface PolicyConfig {
  agentName: string;
  totalBudgetUsd: number;
  perCallMaxUsd: number;
  windowLimitUsd: number;
  windowSeconds: number;
  allowHostSuffixes: string[];
  blockedHosts: string[];
  requireApprovalAboveUsd: number;
}

export type RuntimePolicy = PolicyConfig & { killSwitch: boolean };

export const defaultPolicy: PolicyConfig = {
  agentName: "research-agent",
  totalBudgetUsd: 5,
  perCallMaxUsd: 0.5,
  windowLimitUsd: 2,
  windowSeconds: 12,
  allowHostSuffixes: ["localhost"],
  blockedHosts: [],
  requireApprovalAboveUsd: 0.3,
};

export type PolicyPresetName = "research" | "strict" | "metered" | "trader";

export interface PolicyPreset {
  name: PolicyPresetName;
  summary: string;
  config: Omit<PolicyConfig, "agentName">;
}

export const POLICY_PRESETS: Record<PolicyPresetName, PolicyPreset> = {
  research: {
    name: "research",
    summary: "Balanced limits for autonomous research calls with approval on larger spends",
    config: {
      totalBudgetUsd: 5,
      perCallMaxUsd: 0.5,
      windowLimitUsd: 2,
      windowSeconds: 60,
      allowHostSuffixes: ["localhost"],
      blockedHosts: [],
      requireApprovalAboveUsd: 0.3,
    },
  },
  strict: {
    name: "strict",
    summary: "Tight caps and low approval gate for untrusted or newly wired agents",
    config: {
      totalBudgetUsd: 1,
      perCallMaxUsd: 0.1,
      windowLimitUsd: 0.25,
      windowSeconds: 60,
      allowHostSuffixes: ["localhost"],
      blockedHosts: [],
      requireApprovalAboveUsd: 0.05,
    },
  },
  metered: {
    name: "metered",
    summary: "Small per-call cap with steady rolling throughput for metered APIs",
    config: {
      totalBudgetUsd: 20,
      perCallMaxUsd: 0.25,
      windowLimitUsd: 5,
      windowSeconds: 300,
      allowHostSuffixes: ["localhost"],
      blockedHosts: [],
      requireApprovalAboveUsd: 0.2,
    },
  },
  trader: {
    name: "trader",
    summary: "Higher budget and per-call headroom for market and trading data APIs",
    config: {
      totalBudgetUsd: 100,
      perCallMaxUsd: 5,
      windowLimitUsd: 25,
      windowSeconds: 60,
      allowHostSuffixes: ["localhost"],
      blockedHosts: [],
      requireApprovalAboveUsd: 2,
    },
  },
};

export const POLICY_PRESET_NAMES = Object.keys(POLICY_PRESETS) as PolicyPresetName[];

export function getPolicyPreset(name: string): PolicyPreset | undefined {
  const key = name.trim().toLowerCase() as PolicyPresetName;
  return POLICY_PRESETS[key];
}

export function resolvePolicyPreset(name: string, agentName = defaultPolicy.agentName): PolicyConfig {
  const preset = getPolicyPreset(name);
  if (!preset) {
    throw new PolicyValidationError(
      `unknown policy preset "${name}". Known presets: ${POLICY_PRESET_NAMES.join(", ")}`,
    );
  }
  return {
    agentName,
    ...preset.config,
    allowHostSuffixes: [...preset.config.allowHostSuffixes],
    blockedHosts: [...preset.config.blockedHosts],
  };
}

export interface PolicyTemplate {
  preset?: PolicyPresetName;
  totalBudgetUsd: number;
  perCallMaxUsd: number;
  windowLimitUsd: number;
  windowSeconds: number;
  allowHostSuffixes: string[];
  blockedHosts: string[];
  requireApprovalAboveUsd: number;
}

const PRIVATE_HOST_SUFFIXES = [
  "localhost",
  "local",
  "internal",
  "lan",
  "home",
  "corp",
  "intranet",
  "localdomain",
  "arpa",
];

function stripHostPort(raw: string): string {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  if (trimmed.startsWith("[")) {
    const end = trimmed.indexOf("]");
    return end === -1 ? trimmed.slice(1) : trimmed.slice(1, end);
  }
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon === lastColon) return trimmed.slice(0, firstColon);
  return trimmed;
}

function isPrivateIpv4(host: string): boolean {
  const parts = host.split(".");
  if (parts.length !== 4 || parts.some((p) => !/^\d+$/.test(p))) return false;
  const nums = parts.map(Number);
  if (nums.some((n) => n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  return false;
}

function isPrivateIpv6(host: string): boolean {
  if (!host.includes(":")) return false;
  const lower = host.toLowerCase();
  if (lower === "::1" || lower === "::" || lower === "0:0:0:0:0:0:0:1" || lower === "0:0:0:0:0:0:0:0") return true;
  if (lower.startsWith("fc") || lower.startsWith("fd") || lower.startsWith("fe80:") || lower.startsWith("fe8") || lower.startsWith("fe9") || lower.startsWith("fea") || lower.startsWith("feb")) {
    return true;
  }
  if (lower.startsWith("::ffff:")) return isPrivateIpv4(lower.slice(7));
  return false;
}

export function isPrivateHost(host: string): boolean {
  const bare = stripHostPort(host).replace(/^\.+|\.+$/g, "");
  if (!bare) return true;
  if (bare === "*") return false;
  if (isPrivateIpv4(bare) || isPrivateIpv6(bare)) return true;
  for (const suffix of PRIVATE_HOST_SUFFIXES) {
    if (bare === suffix || bare.endsWith("." + suffix)) return true;
  }
  if (!bare.includes(".")) return true;
  return false;
}

export interface ScrubPolicyResult {
  template: PolicyTemplate;
  scrubbedHosts: string[];
}

export function scrubPolicyTemplate(raw: Partial<PolicyConfig> & { preset?: string }): ScrubPolicyResult {
  const scrubbedHosts: string[] = [];
  const cleanHostList = (input: unknown): string[] => {
    if (!Array.isArray(input)) return [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of input) {
      if (typeof item !== "string") continue;
      const trimmed = item.trim().toLowerCase();
      if (!trimmed) continue;
      if (isPrivateHost(trimmed)) {
        if (!scrubbedHosts.includes(trimmed)) scrubbedHosts.push(trimmed);
        continue;
      }
      if (!seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
    return out;
  };

  const preset = typeof raw.preset === "string" ? getPolicyPreset(raw.preset)?.name : undefined;
  const base = preset ? POLICY_PRESETS[preset].config : defaultPolicy;
  const candidate: PolicyTemplate = {
    ...(preset ? { preset } : {}),
    totalBudgetUsd: typeof raw.totalBudgetUsd === "number" ? raw.totalBudgetUsd : base.totalBudgetUsd,
    perCallMaxUsd: typeof raw.perCallMaxUsd === "number" ? raw.perCallMaxUsd : base.perCallMaxUsd,
    windowLimitUsd: typeof raw.windowLimitUsd === "number" ? raw.windowLimitUsd : base.windowLimitUsd,
    windowSeconds: typeof raw.windowSeconds === "number" ? raw.windowSeconds : base.windowSeconds,
    requireApprovalAboveUsd:
      typeof raw.requireApprovalAboveUsd === "number" ? raw.requireApprovalAboveUsd : base.requireApprovalAboveUsd,
    allowHostSuffixes: cleanHostList(raw.allowHostSuffixes ?? []),
    blockedHosts: cleanHostList(raw.blockedHosts ?? []),
  };
  const { preset: _ignored, ...patch } = candidate;
  validatePolicyPatch(patch as Record<string, unknown>);
  return { template: candidate, scrubbedHosts };
}

export const POLICY_FIELDS = {
  totalBudgetUsd: "usd",
  perCallMaxUsd: "usd",
  windowLimitUsd: "usd",
  windowSeconds: "seconds",
  requireApprovalAboveUsd: "usd",
  allowHostSuffixes: "host-list",
  blockedHosts: "host-list",
  killSwitch: "boolean",
  agentName: "string",
} as const;

export type PolicyField = keyof typeof POLICY_FIELDS;

export const POLICY_FLAG_ALIASES: Record<string, PolicyField> = {
  budget: "totalBudgetUsd",
  "max-budget": "totalBudgetUsd",
  "total-budget": "totalBudgetUsd",
  "per-call": "perCallMaxUsd",
  "max-per-call": "perCallMaxUsd",
  "window-limit": "windowLimitUsd",
  "spend-limit": "windowLimitUsd",
  "window-seconds": "windowSeconds",
  window: "windowSeconds",
  "approve-above": "requireApprovalAboveUsd",
  "ask-above": "requireApprovalAboveUsd",
  "allow-hosts": "allowHostSuffixes",
  allow: "allowHostSuffixes",
  "block-hosts": "blockedHosts",
  block: "blockedHosts",
  pause: "killSwitch",
  freeze: "killSwitch",
};

export function resolvePolicyField(name: string): PolicyField | undefined {
  if (name in POLICY_FIELDS) return name as PolicyField;
  const lower = name.trim().toLowerCase();
  if (lower in POLICY_FLAG_ALIASES) return POLICY_FLAG_ALIASES[lower];
  return (Object.keys(POLICY_FIELDS) as PolicyField[]).find((k) => k.toLowerCase() === lower);
}

export function clonePolicy(
  stateDir: string,
  sourceAgent: string,
  targetAgent: string,
  opts: { scrubPrivateHosts?: boolean } = {},
): RuntimePolicy {
  const srcFile = path.join(stateDir, policyFileName(sourceAgent));
  if (!fs.existsSync(srcFile)) {
    throw new PolicyValidationError(`no policy found for agent "${sourceAgent}" in ${stateDir}`);
  }
  const src = new PolicyStore(stateDir, sourceAgent).load();
  const basePatch: Partial<RuntimePolicy> = opts.scrubPrivateHosts
    ? (() => {
        const { preset: _p, ...tpl } = scrubPolicyTemplate(src).template;
        return { ...tpl, killSwitch: false };
      })()
    : {
        totalBudgetUsd: src.totalBudgetUsd,
        perCallMaxUsd: src.perCallMaxUsd,
        windowLimitUsd: src.windowLimitUsd,
        windowSeconds: src.windowSeconds,
        allowHostSuffixes: [...src.allowHostSuffixes],
        blockedHosts: [...src.blockedHosts],
        requireApprovalAboveUsd: src.requireApprovalAboveUsd,
        killSwitch: false,
      };
  const dst = new PolicyStore(stateDir, targetAgent);
  dst.save({ ...basePatch, agentName: targetAgent });
  return dst.load();
}

export function policyFileName(agentName?: string): string {
  return !agentName || agentName === defaultPolicy.agentName ? "config.json" : `config.${slug(agentName)}.json`;
}

export function slug(agentName: string): string {
  const cleaned = agentName.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[-.]+|[-.]+$/g, "");
  return cleaned || "agent";
}

function nearest(field: string): string | undefined {
  const keys = Object.keys(POLICY_FIELDS);
  const lower = field.toLowerCase();
  return (
    keys.find((k) => k.toLowerCase() === lower) ??
    keys.find((k) => k.toLowerCase().startsWith(lower.slice(0, 6))) ??
    keys.find((k) => lower.startsWith(k.toLowerCase().slice(0, 6)))
  );
}

export class PolicyValidationError extends Error {}

export function validatePolicyPatch(patch: Record<string, unknown>): void {
  for (const [field, value] of Object.entries(patch)) {
    if (!(field in POLICY_FIELDS)) {
      const guess = nearest(field);
      throw new PolicyValidationError(
        `unknown policy field "${field}"${guess ? ` — did you mean "${guess}"?` : ""}\n` +
          `known fields: ${Object.keys(POLICY_FIELDS).join(", ")}`,
      );
    }
    const kind = POLICY_FIELDS[field as PolicyField];
    if (kind === "usd" || kind === "seconds") {
      if (typeof value !== "number" || !Number.isFinite(value))
        throw new PolicyValidationError(`${field} must be a number, got ${JSON.stringify(value)}`);
      if (value < 0) throw new PolicyValidationError(`${field} cannot be negative (got ${value})`);
      if (kind === "seconds" && value < 1)
        throw new PolicyValidationError(`${field} must be at least 1 second (got ${value})`);
    }
    if (kind === "host-list") {
      if (!Array.isArray(value) || value.some((h) => typeof h !== "string"))
        throw new PolicyValidationError(`${field} must be a list of hostnames, got ${JSON.stringify(value)}`);
    }
    if (kind === "boolean" && typeof value !== "boolean")
      throw new PolicyValidationError(`${field} must be true or false, got ${JSON.stringify(value)}`);
  }
}

export function policyWarnings(p: RuntimePolicy): string[] {
  const out: string[] = [];
  if (p.requireApprovalAboveUsd >= p.perCallMaxUsd)
    out.push(
      `the approval gate can never fire: requireApprovalAboveUsd ($${p.requireApprovalAboveUsd.toFixed(2)}) is not below ` +
        `perCallMaxUsd ($${p.perCallMaxUsd.toFixed(2)}), so anything big enough to need your approval is hard-blocked first. ` +
        `Lower requireApprovalAboveUsd or raise perCallMaxUsd.`,
    );
  if (p.windowLimitUsd >= p.totalBudgetUsd)
    out.push(
      `the velocity breaker will usually trip before the total budget: windowLimitUsd ($${p.windowLimitUsd.toFixed(2)}) ` +
        `is not below totalBudgetUsd ($${p.totalBudgetUsd.toFixed(2)}), so spend is reported as "too fast" rather than "out of money".`,
    );
  if (p.allowHostSuffixes.includes("*"))
    out.push(`allowHostSuffixes contains "*" — the host allowlist is disabled and the agent may pay any host.`);
  return out;
}

export class PolicyStore {
  private file: string;

  constructor(stateDir: string, agentName?: string) {
    fs.mkdirSync(stateDir, { recursive: true });
    this.file = path.join(stateDir, policyFileName(agentName));
    if (!fs.existsSync(this.file))
      fs.writeFileSync(this.file, JSON.stringify({ ...defaultPolicy, agentName: agentName ?? defaultPolicy.agentName }, null, 2));
  }

  load(): RuntimePolicy {
    const cfg = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<RuntimePolicy>;
    return { ...defaultPolicy, killSwitch: false, ...cfg };
  }

  save(patch: Partial<RuntimePolicy>): void {
    validatePolicyPatch(patch as Record<string, unknown>);
    const next = { ...this.load(), ...patch };
    fs.writeFileSync(this.file, JSON.stringify(next, null, 2));
  }
}

export type PolicyDecision =
  | { allowed: true }
  | {
      allowed: false;
      rule: PolicyRule;
      detail: string;
      recoverable: boolean;
      requestId?: string;
      quotedMicro?: bigint;
      capMicro?: bigint;
      retryAfterMs?: number;
    };

export interface PolicyContext {
  host: string;
  amountMicro: bigint;
  spendTotalMicro: bigint;
  topupsMicro: bigint;
  windowSpendMicro: bigint;
  walletBalanceMicro?: bigint;
  escrowedMicro?: bigint;
  scheme?: "exact" | "upto";
}

export function effectiveBudgetMicro(policy: RuntimePolicy, topupsMicro: bigint): bigint {
  const configured = usd(policy.totalBudgetUsd);
  return configured < topupsMicro ? configured : topupsMicro;
}

export function evaluatePolicy(policy: RuntimePolicy, ctx: PolicyContext): PolicyDecision {
  if (policy.killSwitch)
    return {
      allowed: false,
      rule: "kill_switch",
      detail: "human paused all spending for this agent",
      recoverable: true,
    };

  const isUpto = ctx.scheme === "upto";
  const priced = isUpto ? "ceiling" : "price";

  const bare = ctx.host.split(":")[0].toLowerCase();
  const matches = (suffix: string) => suffix === "*" || bare === suffix || bare.endsWith("." + suffix);
  if (!policy.allowHostSuffixes.some(matches))
    return {
      allowed: false,
      rule: "host_not_allowlisted",
      detail: `"${bare}" not in allowHostSuffixes [${policy.allowHostSuffixes.join(", ")}]`,
      recoverable: false,
      quotedMicro: ctx.amountMicro,
    };
  if (policy.blockedHosts.some(matches))
    return {
      allowed: false,
      rule: "host_blocked",
      detail: `"${bare}" appears in blockedHosts`,
      recoverable: false,
      quotedMicro: ctx.amountMicro,
    };

  const perCallCap = usd(policy.perCallMaxUsd);
  if (ctx.amountMicro > perCallCap)
    return {
      allowed: false,
      rule: "per_call_cap",
      detail: `${priced} ${fmtUsd(ctx.amountMicro)} exceeds per-call cap of $${policy.perCallMaxUsd.toFixed(2)}`,
      recoverable: false,
      quotedMicro: ctx.amountMicro,
      capMicro: perCallCap,
    };

  const windowCap = usd(policy.windowLimitUsd);
  if (ctx.windowSpendMicro + ctx.amountMicro > windowCap)
    return {
      allowed: false,
      rule: "velocity_circuit_breaker",
      detail: `rolling ${policy.windowSeconds}s spend would exceed $${policy.windowLimitUsd.toFixed(2)} limit`,
      recoverable: true,
      quotedMicro: ctx.amountMicro,
      capMicro: windowCap,
      retryAfterMs: policy.windowSeconds * 1000,
    };

  const budget = effectiveBudgetMicro(policy, ctx.topupsMicro);
  const escrowed = ctx.escrowedMicro ?? 0n;
  const remaining = budget - ctx.spendTotalMicro - escrowed;
  if (remaining < ctx.amountMicro) {
    const boundByConfig = usd(policy.totalBudgetUsd) < ctx.topupsMicro;
    return {
      allowed: false,
      rule: "budget_exhausted",
      detail:
        `remaining allowance ${fmtUsd(remaining < 0n ? 0n : remaining)} is below the ${fmtUsd(ctx.amountMicro)} ${priced} ` +
        (escrowed > 0n ? `(${fmtUsd(escrowed)} is locked in open channels) ` : "") +
        (boundByConfig
          ? `(capped by totalBudgetUsd $${policy.totalBudgetUsd.toFixed(2)}; ${fmtUsd(ctx.topupsMicro)} funded)`
          : `(${fmtUsd(ctx.topupsMicro)} funded — top up with \`allowance topup <usd>\`)`),
      recoverable: true,
      quotedMicro: ctx.amountMicro,
      capMicro: budget,
    };
  }

  if (ctx.walletBalanceMicro !== undefined && ctx.walletBalanceMicro < ctx.amountMicro)
    return {
      allowed: false,
      rule: "insufficient_funds",
      detail:
        `the wallet holds ${fmtUsd(ctx.walletBalanceMicro < 0n ? 0n : ctx.walletBalanceMicro)} of spendable USDC, ` +
        `below the ${fmtUsd(ctx.amountMicro)} ` +
        (isUpto ? `deposit the channel escrows (the ceiling leaves the wallet when it opens). ` : `price. `) +
        `The allowance allows this payment; the wallet cannot cover it. ` +
        `Send USDC to the agent's wallet.`,
      recoverable: true,
      quotedMicro: ctx.amountMicro,
      capMicro: ctx.walletBalanceMicro < 0n ? 0n : ctx.walletBalanceMicro,
    };

  return { allowed: true };
}

import fs from "node:fs";
import path from "node:path";

export type SettlementMode = "practice" | "live";

export const DEFAULT_KEY_ENV = "AGENT_PRIVATE_KEY";
export const TREASURY_KEY_ENV = "TREASURY_PRIVATE_KEY";
const DEFAULT_AGENT = "research-agent";
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/i;

export interface AgentModeInfo {
  network: string;
  address: string;
  rpcUrl?: string;
  keyEnv?: string;
  at?: string;
}

export interface ModeInfo {
  mode: SettlementMode;
  network?: string;
  address?: string;
  rpcUrl?: string;
  keyEnv?: string;
  treasuryAddress?: string;
  treasuryKeyEnv?: string;
  agents?: Record<string, AgentModeInfo>;
  at?: string;
}

const FILE = "mode.json";

export const PRACTICE_BANNER = "Practice money — this is a local simulated ledger, no real money can move";

export function assertValidEnvName(name: string): string {
  const trimmed = name.trim();
  if (!ENV_NAME_RE.test(trimmed))
    throw new Error(`"${trimmed}" is not an environment variable name; pass a variable name like AGENT_PRIVATE_KEY_TRADER, never a raw private key`);
  return trimmed;
}

export function defaultAgentKeyEnv(agentName?: string): string {
  if (!agentName || agentName === DEFAULT_AGENT) return DEFAULT_KEY_ENV;
  const suffix = agentName
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return suffix ? `${DEFAULT_KEY_ENV}_${suffix}` : DEFAULT_KEY_ENV;
}

function readRawMode(stateDir: string): ModeInfo {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(stateDir, FILE), "utf8")) as Partial<ModeInfo>;
    if (raw.mode === "live") return { ...raw, mode: "live" };
  } catch {
  }
  return { mode: "practice" };
}

export function readMode(stateDir: string, agentName?: string): ModeInfo {
  const raw = readRawMode(stateDir);
  if (raw.mode !== "live") return { mode: "practice" };
  if (!agentName) return raw;
  const agents = raw.agents;
  if (agents && Object.prototype.hasOwnProperty.call(agents, agentName)) {
    const entry = agents[agentName]!;
    return {
      mode: "live",
      network: entry.network,
      address: entry.address,
      rpcUrl: entry.rpcUrl ?? raw.rpcUrl,
      keyEnv: entry.keyEnv ?? defaultAgentKeyEnv(agentName),
      treasuryAddress: raw.treasuryAddress,
      treasuryKeyEnv: raw.treasuryKeyEnv,
      agents,
      at: entry.at ?? raw.at,
    };
  }
  if (agents && Object.keys(agents).length > 0) {
    if (agentName === DEFAULT_AGENT && raw.address) {
      return { ...raw, mode: "live", keyEnv: raw.keyEnv ?? DEFAULT_KEY_ENV };
    }
    return { mode: "practice" };
  }
  return { ...raw, mode: "live", keyEnv: raw.keyEnv ?? DEFAULT_KEY_ENV };
}

export function writeMode(stateDir: string, info: ModeInfo): void {
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = readRawMode(stateDir);
  if (info.keyEnv) assertValidEnvName(info.keyEnv);
  if (info.treasuryKeyEnv) assertValidEnvName(info.treasuryKeyEnv);
  const next: ModeInfo = {
    ...(existing.mode === "live" ? existing : {}),
    ...info,
    ...(info.agents !== undefined ? { agents: info.agents } : existing.agents ? { agents: existing.agents } : {}),
    ...(info.treasuryAddress !== undefined
      ? { treasuryAddress: info.treasuryAddress }
      : existing.treasuryAddress
        ? { treasuryAddress: existing.treasuryAddress }
        : {}),
    ...(info.treasuryKeyEnv !== undefined
      ? { treasuryKeyEnv: info.treasuryKeyEnv }
      : existing.treasuryKeyEnv
        ? { treasuryKeyEnv: existing.treasuryKeyEnv }
        : {}),
    at: existing.at ?? new Date().toISOString(),
  };
  fs.writeFileSync(path.join(stateDir, FILE), JSON.stringify(next, null, 2));
}

export function writeAgentMode(
  stateDir: string,
  agentName: string,
  entry: AgentModeInfo,
  extra: { treasuryAddress?: string; treasuryKeyEnv?: string } = {},
): ModeInfo {
  fs.mkdirSync(stateDir, { recursive: true });
  const existing = readRawMode(stateDir);
  const keyEnv = entry.keyEnv ? assertValidEnvName(entry.keyEnv) : defaultAgentKeyEnv(agentName);
  const treasuryKeyEnv = extra.treasuryKeyEnv ? assertValidEnvName(extra.treasuryKeyEnv) : existing.treasuryKeyEnv;
  const agents: Record<string, AgentModeInfo> = { ...(existing.agents ?? {}) };
  if (existing.mode === "live" && existing.address && !agents[DEFAULT_AGENT] && agentName !== DEFAULT_AGENT && Object.keys(agents).length === 0) {
    agents[DEFAULT_AGENT] = {
      network: existing.network ?? entry.network,
      address: existing.address,
      ...(existing.rpcUrl ? { rpcUrl: existing.rpcUrl } : {}),
      keyEnv: existing.keyEnv ?? DEFAULT_KEY_ENV,
      at: existing.at,
    };
  }
  const now = new Date().toISOString();
  agents[agentName] = {
    network: entry.network,
    address: entry.address,
    ...(entry.rpcUrl ? { rpcUrl: entry.rpcUrl } : {}),
    keyEnv,
    at: existing.agents?.[agentName]?.at ?? now,
  };
  const setTop = agentName === DEFAULT_AGENT || !existing.address;
  const next: ModeInfo = {
    mode: "live",
    network: setTop ? entry.network : (existing.network ?? entry.network),
    address: setTop ? entry.address : existing.address,
    ...(setTop && entry.rpcUrl ? { rpcUrl: entry.rpcUrl } : existing.rpcUrl ? { rpcUrl: existing.rpcUrl } : {}),
    keyEnv: setTop ? keyEnv : (existing.keyEnv ?? DEFAULT_KEY_ENV),
    ...(extra.treasuryAddress ?? existing.treasuryAddress
      ? { treasuryAddress: extra.treasuryAddress ?? existing.treasuryAddress }
      : {}),
    ...(treasuryKeyEnv ? { treasuryKeyEnv } : {}),
    agents,
    at: existing.at ?? now,
  };
  fs.writeFileSync(path.join(stateDir, FILE), JSON.stringify(next, null, 2));
  return next;
}

export function listLiveAgents(stateDir: string): string[] {
  const raw = readRawMode(stateDir);
  if (raw.mode !== "live") return [];
  const names = new Set<string>(Object.keys(raw.agents ?? {}));
  if (raw.address && names.size === 0) names.add(DEFAULT_AGENT);
  return [...names].sort();
}

export function resolveAgentKey(
  stateDir: string,
  agentName: string,
  env: NodeJS.ProcessEnv = process.env,
  explicitKeyEnv?: string,
): { keyEnv: string; privateKey?: string } {
  if (explicitKeyEnv) {
    const keyEnv = assertValidEnvName(explicitKeyEnv);
    return { keyEnv, privateKey: env[keyEnv]?.trim() || undefined };
  }
  const m = readMode(stateDir, agentName);
  if (m.mode === "live" && m.keyEnv) {
    return { keyEnv: m.keyEnv, privateKey: env[m.keyEnv]?.trim() || undefined };
  }
  const derived = defaultAgentKeyEnv(agentName);
  if (env[derived]?.trim()) return { keyEnv: derived, privateKey: env[derived]!.trim() };
  return { keyEnv: DEFAULT_KEY_ENV, privateKey: env[DEFAULT_KEY_ENV]?.trim() || undefined };
}

export function describeMode(info: ModeInfo): string {
  if (info.mode !== "live") return PRACTICE_BANNER;
  return `REAL MONEY — payments settle in USDC on ${info.network ?? "a live network"}`;
}

export function describeTopUp(info: ModeInfo): string {
  if (info.mode !== "live")
    return "Practice money — the allowance and the simulated balance both went up, nothing real moved";
  return (
    "REAL MONEY — this raised the ceiling only. No USDC was transferred: " +
    "send USDC to the agent's wallet yourself, then check it with `status`."
  );
}

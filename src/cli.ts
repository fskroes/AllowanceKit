#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { createAgent, decideApproval, allowanceRemaining, listAgents, topUp, DEFAULT_AGENT_NAME } from "./wallet.ts";
import { startDashboard } from "./dashboard-server.ts";
import { fmtUsd, fmtUsdSmart, usd } from "./money.ts";
import {
  POLICY_FIELDS,
  POLICY_PRESETS,
  POLICY_PRESET_NAMES,
  PolicyValidationError,
  RULE_LABELS,
  clonePolicy,
  policyFileName,
  policyWarnings,
  resolvePolicyField,
  resolvePolicyPreset,
  scrubPolicyTemplate,
  type PolicyConfig,
  type PolicyField,
  type PolicyTemplate,
  type RuntimePolicy,
} from "./policy.ts";
import { attestFromLedger, verifyAttestation, type SignedAttestation } from "./attestation.ts";
import { runDemo } from "./demo-run.ts";
import {
  deliver,
  deliverCloud,
  providerEnvVar,
  startHeartbeat,
  cloudWhoami,
  NotifyStore,
  Notifier,
  CLOUD_ENV,
  CLOUD_DEFAULT_URL,
} from "./notify.ts";
import {
  describeMode,
  describeTopUp,
  readMode,
  resolveAgentKey,
  TREASURY_KEY_ENV,
} from "./mode.ts";
import { fundAgent, sweepAgent, TreasuryError } from "./treasury.ts";
import { NETWORKS, createLiveAgent, family, isMainnet, mainnetName } from "./live.ts";
import {
  SOLANA_NETWORKS,
  solanaNetworkInfo,
  usdcBalanceMicroSolana,
  solBalanceLamportsSolana,
  normalizeSolanaKey,
  solanaSigner,
  probeSolanaLibs,
  describeSolanaKeyFormat,
} from "./solana.ts";
import { ChannelStore, reconcileAndNotify, reclaimChannel, solanaAccountRpc } from "./channels.ts";
import { withLock } from "./lock.ts";
import { checkTreasuryAta, createSolanaUptoOperator } from "./seller-upto.ts";
import { runtimeVersion } from "./version.ts";
import { usdcBalanceMicro, RPC_DEFAULTS } from "./usdc.ts";
import { payingFetch } from "./payer.ts";
import { DEFAULT_GRANT_TTL_MS } from "./approvals.ts";
import type { LedgerEvent } from "./ledger.ts";
import { CLI, NAME } from "./cli-name.ts";

const HELP = `${NAME} — a spending allowance for your AI agent

Getting started
  ${CLI} init                    create the agent's wallet
  ${CLI} topup 5.00              fund the allowance
  ${CLI} demo                    watch the whole thing work, end to end
  ${CLI} dashboard               live spending, kill switch, approvals

Commands
  init                            provision the agent wallet in ./.allowance
  init --preset <name>            start with a preset (research, strict, metered, trader)
  init --from <url>               copy limits from a public proof or policy template URL
  init --live [--network <net>]   provision for REAL MONEY on a live network (see below)
  topup <usd>                     add to the allowance
  fund <usd>                      transfer USDC from Treasury to agent sub-wallet and raise ceiling
  sweep [usd|all]                 return USDC from agent sub-wallet to Treasury and lower ceiling
  pay <url>                       make one payment to an x402 URL, print the result
  doctor [--seller]               check your setup: node, viem, keys, RPC, permissions
                                  (--seller also checks the Solana upto treasury ATA)
  status                          what is left, what the limits are, what needs you
  policy                          show every limit
  policy <field> <value>          change one limit (accepts plain names like max-per-call)
  policy presets                  list deterministic policy presets
  policy preset <name>            apply a deterministic preset
  policy clone <agent>            copy limits from another agent in this state directory
  attest [--evidence] [--publish] sign an EIP-712 behavior attestation from the audit ledger
  attest verify <file> [--on-chain] verify a signed attestation (and optional on-chain txs)
  approvals                       payments waiting for your decision, and live grants
  approve <id> | deny <id>        decide one
  audit [--json]                  the full spending history
  channels [list] [--json]        Solana upto payment channels and money in escrow
  channels reconcile              read the chain and resolve open/unknown channels
  channels reclaim <id> | sweep   take a stuck deposit back (needs a little SOL)
  channels sweep --seller        retry seller refunds and rent cleanup (seller keys required)
  notify                          where alerts are sent, and on what
  agents                          every agent sharing this state directory
  dashboard [--port <n>]          live dashboard (default http://localhost:4030)
  demo                            run the built-in demo into ./.allowance-demo

Real money in five commands (Base Sepolia is free testnet USDC)
  export AGENT_PRIVATE_KEY=0x...           your wallet key — read from the env, never stored
  ${CLI} init --live                  mark this directory live, print the wallet address
  # send USDC to that address, then:
  ${CLI} topup 5.00                   set the ceiling the agent may spend
  ${CLI} pay https://api.example.com/paid   make a real payment
  Mainnet (real money): ${CLI} init --live --network base   (asks you to confirm)

Limits you can set with \`policy\`
  totalBudgetUsd <usd>            hard lifetime cap on this agent's spending
  perCallMaxUsd <usd>             most it may pay for any single call
  windowLimitUsd <usd>            most it may spend inside a rolling window
  windowSeconds <n>               how long that window is
  requireApprovalAboveUsd <usd>   payments this size or larger wait for you
  allowHostSuffixes <hosts>       only these sites (comma-separated)
  blockedHosts <hosts>            never these sites (comma-separated)
  killSwitch true|false           freeze or unfreeze all spending

Approving
  approve <id>                    covers exactly that payment, for 24 hours
  approve <id> --budget 2.00      let the grant cover $2.00 of spend to that host
  approve <id> --expires 2h       or 30m, 7d, never

Alerts you can set with \`notify\`
  notify webhook <url>            POST every alert to Slack, Discord, Zapier, you
  notify email <address>          mail every alert (needs a provider key, see below)
  notify sms +31612345678         text every alert (needs Twilio keys, see below)
  notify push <topic>             phone push over ntfy.sh — no account needed
  notify cloud <workspace-key>    send every decision + a heartbeat to Wallie Cloud
  notify heartbeat <url>          ping a dead-man's switch while the agent runs
  notify test                     send one of each, right now, and report delivery
  notify off                      stop sending anything

Options
  --state <dir>                   state directory (default ./.allowance)
  --seller-state-dir <dir>        seller cleanup index (default ./.allowance-seller)
  --agent <name>                  which agent in that directory (default ${DEFAULT_AGENT_NAME})
  --preset <name>                 policy preset for init/policy (research, strict, metered, trader)
  --max-budget <usd>              set totalBudgetUsd (plain-language flag for init/policy)
  --max-per-call <usd>            set perCallMaxUsd (plain-language flag for init/policy)
  --window-limit <usd>            set windowLimitUsd (plain-language flag for init/policy)
  --window-seconds <n>            set windowSeconds (plain-language flag for init/policy)
  --approve-above <usd>           set requireApprovalAboveUsd (plain-language flag for init/policy)
  --allow-hosts <hosts>           set allowHostSuffixes (comma-separated, for init/policy)
  --block-hosts <hosts>           set blockedHosts (comma-separated, for init/policy)
  --evidence                      include raw txHashes in attest (warns about counterparty exposure)
  --publish                       publish a signed attestation to Wallie Cloud for a public /proof link
  --cloud-url <url>               override Wallie Cloud base URL for attest --publish
  --ttl <duration>                attestation lifetime (default 30d)
  --out <file>                    write signed attestation JSON to a file
  --on-chain                      verify verifiableTxHashes on-chain during attest verify
  --port <n>                      dashboard port (default 4030)
  --json                          machine-readable output where offered
  --from <url|email|number>       policy template URL for init, or verified sender for notify
  --via <resend|postmark>         email provider (default resend)
  --budget <usd>                  spend an approval grant may cover
  --expires <30m|2h|7d|never>     how long an approval grant lasts
  --network <net>                 live network for init --live: base-sepolia, base, solana-devnet, solana
  --rpc <url>                     override the JSON-RPC endpoint for balance reads
  --key-env <VAR>                 env var holding this agent's sub-wallet private key
  --treasury-key-env <VAR>        env var holding the Treasury private key (default ${TREASURY_KEY_ENV})
  --to <address>                  destination Treasury address for sweep
  --task <id>                     optional taskId attached to payment telemetry
  --method <GET|POST>             HTTP method for pay (default GET, or POST with --body)
  --body <json>                   request body for pay
  --yes, -y                       skip the mainnet confirmation prompt (for scripts)
  -h, --help                      this text
  -v, --version                   print the version

Examples
  ${CLI} policy perCallMaxUsd 0.10
  ${CLI} policy allowHostSuffixes api.weather.com,api.search.com
  ${CLI} policy killSwitch true            # freeze everything, right now
  ${CLI} notify webhook https://hooks.slack.com/services/...
  ${CLI} notify email you@example.com --from alerts@yourdomain.com
  ${CLI} status --agent writer-agent       # a second agent, same directory

Keys live in your environment, never in a config file:
  RESEND_API_KEY=...      for --via resend (the default)
  POSTMARK_API_TOKEN=...  for --via postmark
  TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=... TWILIO_FROM=+1...   for notify sms`;

interface Flags {
  state: string;
  agent: string;
  port: number;
  json: boolean;
  from?: string;
  via?: string;
  budget?: number;
  maxBudget?: number;
  maxPerCall?: number;
  windowLimit?: number;
  windowSeconds?: number;
  approveAbove?: number;
  allowHosts?: string;
  blockHosts?: string;
  preset?: string;
  evidence: boolean;
  publish: boolean;
  cloudUrl?: string;
  ttl?: string;
  out?: string;
  onChain: boolean;
  registryAgentId?: string;
  expires?: string;
  live: boolean;
  network?: string;
  rpc?: string;
  keyEnv?: string;
  treasuryKeyEnv?: string;
  to?: string;
  task?: string;
  yes: boolean;
  method?: string;
  body?: string;
  seller: boolean;
  sellerStateDir?: string;
  rest: string[];
}

function parseNonNegativeNumberFlag(raw: string, flagName: string): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new UserError(`${flagName} must be a non-negative number, got "${raw}"`);
  return n;
}

function parseFlags(argv: string[]): Flags {
  const rest: string[] = [];
  let state = process.env.ALLOWANCE_STATE_DIR ?? ".allowance";
  let agentName = process.env.ALLOWANCE_AGENT ?? DEFAULT_AGENT_NAME;
  let port = 4030;
  let json = false;
  let from: string | undefined;
  let via: string | undefined;
  let budget: number | undefined;
  let maxBudget: number | undefined;
  let maxPerCall: number | undefined;
  let windowLimit: number | undefined;
  let windowSeconds: number | undefined;
  let approveAbove: number | undefined;
  let allowHosts: string | undefined;
  let blockHosts: string | undefined;
  let preset: string | undefined;
  let evidence = false;
  let publish = false;
  let cloudUrl: string | undefined;
  let ttl: string | undefined;
  let out: string | undefined;
  let onChain = false;
  let registryAgentId: string | undefined;
  let expires: string | undefined;
  let live = false;
  let network: string | undefined;
  let rpc: string | undefined;
  let keyEnv: string | undefined;
  let treasuryKeyEnv: string | undefined;
  let to: string | undefined;
  let task: string | undefined;
  let yes = false;
  let method: string | undefined;
  let body: string | undefined;
  let seller = false;
  let sellerStateDir: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--state" || a === "--state-dir") state = required(argv[++i], "--state <dir>");
    else if (a.startsWith("--state=")) state = a.slice(8);
    else if (a === "--agent") agentName = required(argv[++i], "--agent <name>");
    else if (a.startsWith("--agent=")) agentName = a.slice(8);
    else if (a === "--port") port = Number(required(argv[++i], "--port <n>"));
    else if (a.startsWith("--port=")) port = Number(a.slice(7));
    else if (a === "--json") json = true;
    else if (a === "--from") from = required(argv[++i], "--from <url|email>");
    else if (a.startsWith("--from=")) from = a.slice(7);
    else if (a === "--via") via = required(argv[++i], "--via <resend|postmark>");
    else if (a.startsWith("--via=")) via = a.slice(6);
    else if (a === "--budget") budget = Number(required(argv[++i], "--budget <usd>"));
    else if (a.startsWith("--budget=")) budget = Number(a.slice(9));
    else if (a === "--max-budget" || a === "--total-budget") maxBudget = parseNonNegativeNumberFlag(required(argv[++i], `${a} <usd>`), a);
    else if (a.startsWith("--max-budget=")) maxBudget = parseNonNegativeNumberFlag(a.slice(13), "--max-budget");
    else if (a.startsWith("--total-budget=")) maxBudget = parseNonNegativeNumberFlag(a.slice(15), "--total-budget");
    else if (a === "--max-per-call" || a === "--per-call") maxPerCall = parseNonNegativeNumberFlag(required(argv[++i], `${a} <usd>`), a);
    else if (a.startsWith("--max-per-call=")) maxPerCall = parseNonNegativeNumberFlag(a.slice(15), "--max-per-call");
    else if (a.startsWith("--per-call=")) maxPerCall = parseNonNegativeNumberFlag(a.slice(11), "--per-call");
    else if (a === "--window-limit" || a === "--spend-limit") windowLimit = parseNonNegativeNumberFlag(required(argv[++i], `${a} <usd>`), a);
    else if (a.startsWith("--window-limit=")) windowLimit = parseNonNegativeNumberFlag(a.slice(15), "--window-limit");
    else if (a.startsWith("--spend-limit=")) windowLimit = parseNonNegativeNumberFlag(a.slice(14), "--spend-limit");
    else if (a === "--window-seconds" || a === "--window") windowSeconds = parseNonNegativeNumberFlag(required(argv[++i], `${a} <seconds>`), a);
    else if (a.startsWith("--window-seconds=")) windowSeconds = parseNonNegativeNumberFlag(a.slice(17), "--window-seconds");
    else if (a.startsWith("--window=")) windowSeconds = parseNonNegativeNumberFlag(a.slice(9), "--window");
    else if (a === "--approve-above" || a === "--ask-above") approveAbove = parseNonNegativeNumberFlag(required(argv[++i], `${a} <usd>`), a);
    else if (a.startsWith("--approve-above=")) approveAbove = parseNonNegativeNumberFlag(a.slice(16), "--approve-above");
    else if (a.startsWith("--ask-above=")) approveAbove = parseNonNegativeNumberFlag(a.slice(12), "--ask-above");
    else if (a === "--allow-hosts" || a === "--allow") allowHosts = required(argv[++i], `${a} <hosts>`);
    else if (a.startsWith("--allow-hosts=")) allowHosts = a.slice(14);
    else if (a.startsWith("--allow=")) allowHosts = a.slice(8);
    else if (a === "--block-hosts" || a === "--block") blockHosts = required(argv[++i], `${a} <hosts>`);
    else if (a.startsWith("--block-hosts=")) blockHosts = a.slice(14);
    else if (a.startsWith("--block=")) blockHosts = a.slice(8);
    else if (a === "--preset") preset = required(argv[++i], "--preset <name>");
    else if (a.startsWith("--preset=")) preset = a.slice(9);
    else if (a === "--evidence") evidence = true;
    else if (a === "--publish") publish = true;
    else if (a === "--cloud-url") cloudUrl = required(argv[++i], "--cloud-url <url>");
    else if (a.startsWith("--cloud-url=")) cloudUrl = a.slice(12);
    else if (a === "--ttl") ttl = required(argv[++i], "--ttl <duration>");
    else if (a.startsWith("--ttl=")) ttl = a.slice(6);
    else if (a === "--out") out = required(argv[++i], "--out <file>");
    else if (a.startsWith("--out=")) out = a.slice(6);
    else if (a === "--on-chain") onChain = true;
    else if (a === "--registry-agent-id") registryAgentId = required(argv[++i], "--registry-agent-id <id>");
    else if (a.startsWith("--registry-agent-id=")) registryAgentId = a.slice(20);
    else if (a === "--expires") expires = required(argv[++i], "--expires <duration>");
    else if (a.startsWith("--expires=")) expires = a.slice(10);
    else if (a === "--live") live = true;
    else if (a === "--network" || a === "--net") network = required(argv[++i], "--network <net>");
    else if (a.startsWith("--network=")) network = a.slice(10);
    else if (a === "--rpc") rpc = required(argv[++i], "--rpc <url>");
    else if (a.startsWith("--rpc=")) rpc = a.slice(6);
    else if (a === "--key-env") keyEnv = required(argv[++i], "--key-env <VAR>");
    else if (a.startsWith("--key-env=")) keyEnv = a.slice(10);
    else if (a === "--treasury-key-env") treasuryKeyEnv = required(argv[++i], "--treasury-key-env <VAR>");
    else if (a.startsWith("--treasury-key-env=")) treasuryKeyEnv = a.slice(19);
    else if (a === "--to") to = required(argv[++i], "--to <address>");
    else if (a.startsWith("--to=")) to = a.slice(5);
    else if (a === "--task") task = required(argv[++i], "--task <id>");
    else if (a.startsWith("--task=")) task = a.slice(7);
    else if (a === "--yes" || a === "-y") yes = true;
    else if (a === "--method") method = required(argv[++i], "--method <GET|POST>");
    else if (a.startsWith("--method=")) method = a.slice(9);
    else if (a === "--body") body = required(argv[++i], "--body <json>");
    else if (a.startsWith("--body=")) body = a.slice(7);
    else if (a === "--seller") seller = true;
    else if (a === "--seller-state-dir") sellerStateDir = required(argv[++i], "--seller-state-dir <dir>");
    else if (a.startsWith("--seller-state-dir=")) sellerStateDir = a.slice(19);
    else rest.push(a);
  }
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError(`--port must be a number between 1 and 65535`);
  if (budget !== undefined && (!Number.isFinite(budget) || budget <= 0))
    throw new UserError(`--budget must be a positive dollar amount`);
  if (!agentName.trim()) throw new UserError(`--agent needs a name`);
  return {
    state: path.resolve(state),
    agent: agentName.trim(),
    port,
    json,
    from,
    via,
    budget,
    maxBudget,
    maxPerCall,
    windowLimit,
    windowSeconds,
    approveAbove,
    allowHosts,
    blockHosts,
    preset,
    evidence,
    publish,
    cloudUrl,
    ttl,
    out,
    onChain,
    registryAgentId,
    expires,
    live,
    network,
    rpc,
    keyEnv,
    treasuryKeyEnv,
    to,
    task,
    yes,
    method,
    body,
    seller,
    sellerStateDir,
    rest,
  };
}

function required(value: string | undefined, usage: string): string {
  if (value === undefined) throw new UserError(`missing value for ${usage}`);
  return value;
}

class UserError extends Error {}

function version(): string {
  return runtimeVersion();
}

function agent(stateDir: string, agentName = DEFAULT_AGENT_NAME) {
  return createAgent(stateDir, agentName);
}

function parseDuration(raw: string): number | null {
  const text = raw.trim().toLowerCase();
  if (text === "never" || text === "forever") return null;
  const m = /^(\d+(?:\.\d+)?)\s*(s|m|h|d)$/.exec(text);
  if (!m) throw new UserError(`could not read "${raw}" as a duration — try 30m, 2h, 7d, or never`);
  const units = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 };
  return Math.round(Number(m[1]) * units[m[2] as keyof typeof units]);
}

function describeDuration(ms: number): string {
  const round = (n: number) => (Math.round(n * 10) / 10).toString();
  if (ms >= 86_400_000) return `${round(ms / 86_400_000)}d`;
  if (ms >= 3_600_000) return `${round(ms / 3_600_000)}h`;
  if (ms >= 60_000) return `${round(ms / 60_000)} min`;
  return `${Math.round(ms / 1000)}s`;
}

async function liveWalletLine(stateDir: string, agentName = DEFAULT_AGENT_NAME): Promise<string | undefined> {
  const mode = readMode(stateDir, agentName);
  if (mode.mode !== "live" || !mode.address || !mode.network) return undefined;
  const sinfo = solanaNetworkInfo(mode.network);
  if (sinfo) {
    const rpc = mode.rpcUrl ?? sinfo.defaultRpc;
    try {
      const balance = await usdcBalanceMicroSolana(rpc, sinfo.mint, mode.address);
      return `wallet         ${fmtUsd(balance)} USDC on ${mode.network}  (${mode.address})`;
    } catch (e) {
      return `wallet         ${mode.address} on ${mode.network} (balance unreadable: ${e instanceof Error ? e.message : String(e)})`;
    }
  }
  const info = NETWORKS[mode.network];
  const rpc = mode.rpcUrl ?? RPC_DEFAULTS[mode.network];
  if (!info || !rpc) return `wallet         ${mode.address} on ${mode.network} (balance unreadable: no RPC configured)`;
  try {
    const balance = await usdcBalanceMicro(rpc, info.usdc, mode.address);
    return `wallet         ${fmtUsd(balance)} USDC on ${mode.network}  (${mode.address})`;
  } catch (e) {
    return `wallet         ${mode.address} on ${mode.network} — balance unreadable: ${e instanceof Error ? e.message : String(e)}`;
  }
}

function requireLiveKey(stateDir: string, agentName = DEFAULT_AGENT_NAME, explicitKeyEnv?: string): { keyEnv: string; privateKey: string } {
  let resolved;
  try {
    resolved = resolveAgentKey(stateDir, agentName, process.env, explicitKeyEnv);
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e));
  }
  if (!resolved.privateKey)
    throw new UserError(
      `live mode needs your wallet's private key in the environment:\n` +
        `  export ${resolved.keyEnv}=0x...\n` +
        `It is read from the environment only — ${NAME} never writes it to any file.`,
    );
  return { keyEnv: resolved.keyEnv, privateKey: resolved.privateKey };
}

async function promptLine(question: string): Promise<string> {
  const readline = await import("node:readline/promises");
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } finally {
    rl.close();
  }
}

async function confirmMainnet(network: string, yes: boolean): Promise<void> {
  if (!isMainnet(network) || yes) return;
  const canonical = mainnetName(network);
  const chain = canonical === "solana" ? "Solana mainnet" : "Base mainnet";
  if (!process.stdin.isTTY)
    throw new UserError(
      `REAL MONEY — this signs USDC payments on ${chain}, not practice.\n` +
        `Re-run with --yes to confirm in a script, or run it in a terminal to confirm by hand.`,
    );
  const answer = await promptLine(`REAL MONEY — payments will settle on ${chain}.\nType "${canonical}" to confirm: `);
  if (answer.trim() !== canonical) throw new UserError(`not confirmed — nothing was changed.`);
}

async function initLive(stateDir: string, flags: Flags): Promise<void> {
  const network = flags.network ?? "base-sepolia";
  if (!family(network))
    throw new UserError(
      `unknown network "${network}" — known: ${[...Object.keys(NETWORKS), ...Object.keys(SOLANA_NETWORKS)].join(", ")}`,
    );
  const existing = readMode(stateDir, flags.agent);
  if (existing.mode === "live" && existing.network && existing.network !== network)
    throw new UserError(
      `${stateDir} is already live on ${existing.network}.\n` +
        `Use a separate --state directory for ${network}, or delete ${path.join(stateDir, "mode.json")} to re-point this one.`,
    );
  const { keyEnv, privateKey } = requireLiveKey(stateDir, flags.agent, flags.keyEnv);
  await confirmMainnet(network, flags.yes);

  let live;
  try {
    live = await createLiveAgent({
      stateDir,
      agentName: flags.agent,
      privateKey,
      keyEnv,
      network,
      rpcUrl: flags.rpc,
    });
  } catch (e) {
    throw new UserError(e instanceof Error ? e.message : String(e));
  }

  console.log(describeMode(readMode(stateDir, flags.agent)));
  console.log(`agent    ${live.agentName}`);
  console.log(`wallet   ${live.address}`);
  console.log(`key env  ${live.keyEnv} (read from env only)`);
  console.log(`network  ${network}${flags.rpc ? ` (rpc ${hostOfUrl(flags.rpc)})` : ""}`);
  console.log(`\nFund it — send USDC to this address on ${network}:`);
  console.log(`  ${live.address}`);
  console.log(`Or fund from Treasury:      ${CLI} fund 5.00 --agent ${live.agentName}`);
  console.log(`Set the spending ceiling:   ${CLI} topup 5.00`);
  console.log(`See the balance and limits: ${CLI} status`);
  console.log(`Make one real payment:      ${CLI} pay <url>`);
}

function ago(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.round(seconds / 60)} min ago`;
  if (seconds < 86_400) return `${Math.round(seconds / 3600)}h ago`;
  return `${Math.round(seconds / 86_400)}d ago`;
}

function hostOfUrl(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function shortPath(url: string): string {
  try {
    const u = new URL(url);
    return u.host + u.pathname;
  } catch {
    return url;
  }
}

function parsePolicyValue(field: string, raw: string): unknown {
  const kind = POLICY_FIELDS[field as PolicyField];
  if (kind === "host-list") {
    const trimmed = raw.trim();
    if (trimmed.startsWith("[")) {
      try {
        return JSON.parse(trimmed);
      } catch {
        throw new UserError(
          `could not read ${field} as a JSON list.\n` +
            `Simplest form:  ${CLI} policy ${field} api.example.com,another.com`,
        );
      }
    }
    return trimmed
      .split(",")
      .map((h) => h.trim())
      .filter(Boolean);
  }
  if (kind === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    throw new UserError(`${field} must be true or false, got "${raw}"`);
  }
  if (kind === "usd" || kind === "seconds") {
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new UserError(`${field} must be a number, got "${raw}"`);
    return n;
  }
  return raw;
}

function describeValue(field: string, value: unknown): string {
  const kind = POLICY_FIELDS[field as PolicyField];
  if (kind === "usd") return `$${Number(value).toFixed(2)}`;
  if (kind === "seconds") return `${value}s`;
  if (kind === "host-list") return (value as string[]).length ? (value as string[]).join(", ") : "(none)";
  return String(value);
}

function plainPolicyPatchFromFlags(flags: Flags): Partial<RuntimePolicy> {
  const patch: Partial<RuntimePolicy> = {};
  const budgetVal = flags.maxBudget ?? flags.budget;
  if (budgetVal !== undefined) patch.totalBudgetUsd = budgetVal;
  if (flags.maxPerCall !== undefined) patch.perCallMaxUsd = flags.maxPerCall;
  if (flags.windowLimit !== undefined) patch.windowLimitUsd = flags.windowLimit;
  if (flags.windowSeconds !== undefined) patch.windowSeconds = flags.windowSeconds;
  if (flags.approveAbove !== undefined) patch.requireApprovalAboveUsd = flags.approveAbove;
  if (flags.allowHosts !== undefined) patch.allowHostSuffixes = parsePolicyValue("allowHostSuffixes", flags.allowHosts) as string[];
  if (flags.blockHosts !== undefined) patch.blockedHosts = parsePolicyValue("blockedHosts", flags.blockHosts) as string[];
  return patch;
}

function applyPolicyPatch(
  rt: { agentName: string; policy: () => RuntimePolicy; policyStore: { save: (patch: Partial<RuntimePolicy>) => void }; ledger: { append: (e: LedgerEvent) => void } },
  patch: Partial<RuntimePolicy>,
): string[] {
  const entries = Object.entries(patch).filter(([k, v]) => k !== "agentName" && v !== undefined);
  if (!entries.length) return [];
  const before = rt.policy();
  rt.policyStore.save(patch);
  const now = new Date().toISOString();
  const changed: string[] = [];
  for (const [field, value] of entries) {
    const prev = before[field as keyof RuntimePolicy];
    if (JSON.stringify(prev) === JSON.stringify(value)) continue;
    rt.ledger.append({ t: "policy_change", at: now, agent: rt.agentName, field, value });
    changed.push(`${field}: ${describeValue(field, prev)} -> ${describeValue(field, value)}`);
  }
  return changed;
}

async function fetchPolicyTemplate(rawUrl: string): Promise<{ template: PolicyTemplate; scrubbedHosts: string[]; sourceUrl: string }> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new UserError(`"${rawUrl}" is not a valid URL. Use https://... (or http://localhost/... for local testing).`);
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new UserError(`--from only supports http:// or https:// URLs (got ${parsed.protocol})`);
  }
  if (parsed.protocol === "http:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    throw new UserError(`--from requires https:// for remote URLs (got ${parsed.protocol}//${parsed.host})`);
  }
  const res = await fetch(parsed.toString(), { headers: { Accept: "application/json" } });
  if (!res.ok) {
    throw new UserError(`could not fetch policy template from ${rawUrl} (HTTP ${res.status})`);
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    throw new UserError(`response from ${rawUrl} was not valid JSON`);
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw new UserError(`policy template from ${rawUrl} must be a JSON object`);
  }
  const record = body as Record<string, unknown>;
  const rawPolicy =
    record.policy && typeof record.policy === "object" && !Array.isArray(record.policy)
      ? (record.policy as Partial<PolicyConfig> & { preset?: string })
      : record.template && typeof record.template === "object" && !Array.isArray(record.template)
        ? (record.template as Partial<PolicyConfig> & { preset?: string })
        : (record as Partial<PolicyConfig> & { preset?: string });
  const { template, scrubbedHosts } = scrubPolicyTemplate(rawPolicy);
  return { template, scrubbedHosts, sourceUrl: parsed.toString() };
}

async function loadEvmAttestationSigner(pk: string): Promise<{ address: string; signTypedData: (args: unknown) => Promise<string> }> {
  let privateKeyToAccount: (key: string) => { address: string; signTypedData: (args: unknown) => Promise<string> };
  try {
    const viemAccounts = "viem/accounts";
    ({ privateKeyToAccount } = await import(viemAccounts));
  } catch {
    throw new UserError("attestations need viem for EIP-712 signing: npm i viem");
  }
  const trimmed = pk.trim();
  const normalized = (trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`) as `0x${string}`;
  try {
    return privateKeyToAccount(normalized);
  } catch (e) {
    throw new UserError(`AGENT_PRIVATE_KEY is not a valid EVM private key: ${e instanceof Error ? e.message : String(e)}`);
  }
}

async function publishProof(
  cloudUrl: string,
  cloudKey: string | undefined,
  payload: { attestation: SignedAttestation; policy: PolicyTemplate; agentName: string; network?: string },
): Promise<{ id: string; url: string; templateUrl: string; initCommand: string; policy: PolicyTemplate }> {
  const endpoint = `${cloudUrl.replace(/\/+$/, "")}/v1/proofs`;
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (cloudKey) headers.Authorization = `Bearer ${cloudKey}`;
  const res = await fetch(endpoint, { method: "POST", headers, body: JSON.stringify(payload) });
  const data = (await res.json().catch(() => null)) as
    | { ok?: boolean; id?: string; url?: string; templateUrl?: string; initCommand?: string; policy?: PolicyTemplate; error?: string }
    | null;
  if (!res.ok || !data?.id || !data?.url) {
    throw new UserError(`failed to publish proof to ${endpoint} (HTTP ${res.status}): ${data?.error ?? "unexpected response"}`);
  }
  return {
    id: data.id,
    url: data.url,
    templateUrl: data.templateUrl ?? `${data.url}.json`,
    initCommand: data.initCommand ?? `npx allowance-kit init --from ${data.url}`,
    policy: data.policy ?? payload.policy,
  };
}

function printWarnings(warnings: string[]): void {
  for (const w of warnings) console.log(`\n  ! ${w}`);
}

function auditLine(e: LedgerEvent): string {
  const t = new Date(e.at).toLocaleTimeString();
  switch (e.t) {
    case "topup":
      return `${t}  TOPUP    ${fmtUsdSmart(BigInt(e.amountMicro)).padStart(9)}  ${e.source === "treasury::fund" ? "funded from treasury" : "added to the allowance"}${e.txHash ? `  ${String(e.txHash).slice(0, 12)}…` : ""}`;
    case "sweep":
      return `${t}  SWEEP    ${fmtUsdSmart(BigInt(e.amountMicro)).padStart(9)}  returned to treasury ${e.to.slice(0, 10)}…${e.txHash ? `  ${String(e.txHash).slice(0, 12)}…` : ""}`;
    case "payment": {
      const escrow =
        e.depositMicro !== undefined
          ? `  deposit ${fmtUsdSmart(BigInt(e.depositMicro))} refund ${fmtUsdSmart(BigInt(e.refundMicro ?? "0"))}`
          : "";
      const metaParts: string[] = [];
      if (e.httpStatus !== undefined) metaParts.push(`HTTP ${e.httpStatus}`);
      if (e.latencyMs !== undefined) metaParts.push(`${e.latencyMs}ms`);
      if (e.taskId) metaParts.push(`task=${e.taskId}`);
      const meta = metaParts.length ? `  [${metaParts.join(" ")}]` : "";
      return `${t}  PAID     ${fmtUsdSmart(BigInt(e.amountMicro)).padStart(9)}  ${shortPath(e.url).padEnd(38)} ${String(e.txHash).slice(0, 12)}…${escrow}${meta}`;
    }
    case "outcome": {
      const val = e.valueMicro !== undefined ? fmtUsdSmart(BigInt(e.valueMicro)).padStart(9) : "".padStart(9);
      const note = e.note ? `  ${e.note}` : "";
      return `${t}  OUTCOME  ${val}  task=${e.taskId}  ${e.status}${note}`;
    }
    case "blocked":
      return `${t}  BLOCKED  ${fmtUsdSmart(BigInt(e.attemptedMicro)).padStart(9)}  ${shortPath(e.url).padEnd(38)} ${RULE_LABELS[e.rule as keyof typeof RULE_LABELS] ?? e.rule}`;
    case "policy_change":
      return `${t}  LIMIT    ${"".padStart(9)}  ${e.field} changed to ${describeValue(e.field, e.value)}`;
    case "approval_requested":
      return `${t}  ASKED    ${fmtUsdSmart(BigInt(e.amountMicro)).padStart(9)}  ${shortPath(e.url).padEnd(38)} waiting for you (${e.id})`;
    case "approval_decided":
      return `${t}  ${e.approved ? "OK'D    " : "DENIED  "} ${fmtUsdSmart(BigInt(e.amountMicro)).padStart(9)}  ${e.host.padEnd(38)} you decided (${e.id})`;
  }
}

async function main(): Promise<void> {
  const [, , cmd, ...rawArgs] = process.argv;

  if (cmd === undefined || cmd === "--help" || cmd === "-h" || cmd === "help") {
    console.log(HELP);
    return;
  }
  if (cmd === "--version" || cmd === "-v" || cmd === "version") {
    console.log(version());
    return;
  }

  const flags = parseFlags(rawArgs);
  const args = flags.rest;
  const stateDir = flags.state;

  switch (cmd) {
    case "init": {
      if (flags.from && flags.preset) {
        throw new UserError(`use either --from <url> or --preset <name>, not both`);
      }
      let initialPatch: Partial<RuntimePolicy> = {};
      let appliedPreset: string | undefined;
      let importedFrom: string | undefined;
      let scrubbedHosts: string[] = [];
      if (flags.from) {
        const fetched = await fetchPolicyTemplate(flags.from);
        const { preset: _preset, ...templatePatch } = fetched.template;
        initialPatch = { ...templatePatch };
        scrubbedHosts = fetched.scrubbedHosts;
        importedFrom = fetched.sourceUrl;
      } else if (flags.preset) {
        const presetCfg = resolvePolicyPreset(flags.preset, flags.agent);
        const { agentName: _agent, ...presetPatch } = presetCfg;
        initialPatch = { ...presetPatch };
        appliedPreset = flags.preset.trim().toLowerCase();
      }
      const flagPatch = plainPolicyPatchFromFlags(flags);
      const combinedPatch: Partial<RuntimePolicy> = { ...initialPatch, ...flagPatch };

      if (flags.live) {
        await initLive(stateDir, flags);
        if (Object.keys(combinedPatch).length) {
          const rt = agent(stateDir, flags.agent);
          applyPolicyPatch(rt, combinedPatch);
          if (appliedPreset) console.log(`preset   ${appliedPreset}`);
          if (importedFrom) console.log(`template ${importedFrom}`);
          if (scrubbedHosts.length) console.log(`scrubbed private hosts: ${scrubbedHosts.join(", ")}`);
          printWarnings(policyWarnings(rt.policy()));
        }
        break;
      }
      const existed = fs.existsSync(path.join(stateDir, "agent.json"));
      const rt = agent(stateDir, flags.agent);
      if (Object.keys(combinedPatch).length) {
        applyPolicyPatch(rt, combinedPatch);
      }
      const mode = readMode(stateDir, flags.agent);
      console.log(`${existed ? "using existing" : "created"} agent wallet ${rt.address}`);
      console.log(`agent       ${rt.agentName}`);
      console.log(`mode        ${describeMode(mode)}`);
      if (appliedPreset) console.log(`preset      ${appliedPreset}`);
      if (importedFrom) console.log(`template    ${importedFrom}`);
      if (scrubbedHosts.length) console.log(`scrubbed    private hosts removed: ${scrubbedHosts.join(", ")}`);
      console.log(`limits file ${path.join(stateDir, policyFileName(rt.agentName))}`);
      printWarnings(policyWarnings(rt.policy()));
      console.log(`\nnext: ${CLI} topup 5.00`);
      break;
    }

    case "topup": {
      const amount = Number(args[0]);
      if (!args.length) throw new UserError(`how much? e.g.  ${CLI} topup 5.00`);
      if (!Number.isFinite(amount) || amount <= 0)
        throw new UserError(`top-up must be a positive dollar amount, got "${args[0]}" — e.g. ${CLI} topup 5.00`);
      const rt = agent(stateDir, flags.agent);
      const mode = readMode(stateDir, flags.agent);
      if (mode.mode === "live" && mode.network && isMainnet(mode.network) && amount > 50 && !flags.yes)
        throw new UserError(
          `REAL MONEY — raising the ceiling to ${fmtUsd(usd(amount))} on ${mainnetName(mode.network) === "solana" ? "Solana" : "Base"} mainnet.\n` +
            `Re-run with --yes to confirm. (Amounts up to $50.00 do not need it.)`,
        );
      const remaining = topUp(rt, amount, "human::cli");
      console.log(`added ${fmtUsd(usd(amount))} to ${rt.agentName}'s allowance`);
      console.log(`the agent can now spend up to ${fmtUsd(remaining)}`);
      console.log(`mode  ${describeTopUp(mode)}`);
      if (mode.mode === "live") {
        const wallet = await liveWalletLine(stateDir, flags.agent);
        if (wallet) console.log(wallet.replace(/^wallet\s+/, "wallet  "));
      }
      break;
    }

    case "fund": {
      const amount = Number(args[0]);
      if (!args.length) throw new UserError(`how much? e.g.  ${CLI} fund 5.00 --agent ${flags.agent}`);
      if (!Number.isFinite(amount) || amount <= 0)
        throw new UserError(`fund must be a positive dollar amount, got "${args[0]}", e.g. ${CLI} fund 5.00`);
      const mode = readMode(stateDir, flags.agent);
      if (mode.mode === "live" && mode.network && isMainnet(mode.network) && amount > 50 && !flags.yes)
        throw new UserError(
          `REAL MONEY: funding ${flags.agent} with ${fmtUsd(usd(amount))} USDC on ${mainnetName(mode.network) === "solana" ? "Solana" : "Base"} mainnet.\n` +
            `Re-run with --yes to confirm. (Amounts up to $50.00 do not need it.)`,
        );
      const res = await fundAgent({
        stateDir,
        agentName: flags.agent,
        amountUsd: amount,
        treasuryKeyEnv: flags.treasuryKeyEnv,
        rpcUrl: flags.rpc,
      });
      if (flags.json) {
        console.log(
          JSON.stringify({
            ...res,
            amountMicro: res.amountMicro.toString(),
            remainingMicro: res.remainingMicro.toString(),
          }),
        );
        break;
      }
      console.log(`funded ${res.agentName} with ${fmtUsd(res.amountMicro)} from Treasury`);
      console.log(`tx        ${res.txHash}`);
      console.log(`from      ${res.from}`);
      console.log(`to        ${res.to}`);
      console.log(`allowance ${fmtUsd(res.remainingMicro)} remaining (ceiling $${res.totalBudgetUsd.toFixed(2)})`);
      break;
    }

    case "sweep": {
      const rawAmt = args[0];
      let amountUsd: number | "all" = "all";
      if (rawAmt !== undefined && rawAmt.toLowerCase() !== "all") {
        const parsed = Number(rawAmt);
        if (!Number.isFinite(parsed) || parsed <= 0)
          throw new UserError(`sweep amount must be "all" or a positive dollar amount, got "${rawAmt}"`);
        amountUsd = parsed;
      }
      const res = await sweepAgent({
        stateDir,
        agentName: flags.agent,
        amountUsd,
        toAddress: flags.to,
        agentKeyEnv: flags.keyEnv,
        treasuryKeyEnv: flags.treasuryKeyEnv,
        rpcUrl: flags.rpc,
      });
      if (flags.json) {
        console.log(
          JSON.stringify({
            ...res,
            amountMicro: res.amountMicro.toString(),
            remainingMicro: res.remainingMicro.toString(),
          }),
        );
        break;
      }
      console.log(
        `swept ${fmtUsd(res.amountMicro)} from ${res.agentName} back to Treasury` +
          (res.relayedByTreasury ? " (gasless EIP-3009 / Treasury fee-paid)" : ""),
      );
      console.log(`tx        ${res.txHash}`);
      console.log(`from      ${res.from}`);
      console.log(`to        ${res.to}`);
      console.log(`allowance ${fmtUsd(res.remainingMicro)} remaining (ceiling $${res.totalBudgetUsd.toFixed(2)})`);
      break;
    }

    case "status": {
      const rt = agent(stateDir, flags.agent);
      const p = rt.policy();
      const totals = rt.ledger.totals(rt.agentName, 0);
      const remaining = allowanceRemaining(rt);
      const pending = rt.approvals.pending();
      const funded = totals.topupsMicro;
      const mode = readMode(stateDir, flags.agent);

      console.log(`agent          ${rt.agentName}  (wallet ${rt.address.slice(0, 10)}…${rt.address.slice(-4)})`);
      console.log(`mode           ${describeMode(mode)}`);
      if (mode.mode === "live" && mode.keyEnv) console.log(`key env        ${mode.keyEnv}`);
      const walletLine = await liveWalletLine(stateDir, flags.agent);
      if (walletLine) console.log(walletLine);
      if (funded === 0n) {
        console.log(`allowance      nothing funded yet — run: ${CLI} topup 5.00`);
      } else {
        const cap = fmtUsd(funded) === `$${p.totalBudgetUsd.toFixed(2)}` ? fmtUsd(funded) : `${fmtUsd(funded)} funded, capped at $${p.totalBudgetUsd.toFixed(2)}`;
        console.log(`allowance      ${fmtUsd(remaining)} left of ${cap}`);
        console.log(`spent          ${fmtUsdSmart(totals.spendTotalMicro)} across ${totals.payments} payments · ${totals.blocks} blocked`);
      }
      console.log(
        `limits         at most $${p.perCallMaxUsd.toFixed(2)} per payment · $${p.windowLimitUsd.toFixed(2)} per ${p.windowSeconds}s · your approval needed at $${p.requireApprovalAboveUsd.toFixed(2)}+`,
      );
      console.log(`sites          only ${p.allowHostSuffixes.join(", ")}${p.blockedHosts.length ? ` · never ${p.blockedHosts.join(", ")}` : ""}`);
      console.log(
        p.killSwitch
          ? `spending       FROZEN by you — resume with: ${CLI} policy killSwitch false`
          : `spending       active — freeze everything with: ${CLI} policy killSwitch true`,
      );
      if (pending.length) {
        const first = pending[0];
        console.log(
          `waiting on you ${pending.length} payment${pending.length > 1 ? "s" : ""} — ` +
            `${fmtUsdSmart(BigInt(first.amountMicro))} to ${first.host}${pending.length > 1 ? " and others" : ""}  (see: ${CLI} approvals)`,
        );
      }
      const grants = rt.approvals.activeGrants();
      if (grants.length)
        console.log(
          `grants         ${grants.length} live approval${grants.length > 1 ? "s" : ""} — ` +
            grants
              .map((g) => `${fmtUsdSmart(rt.approvals.remainingMicro(g))} left for ${g.host}`)
              .slice(0, 3)
              .join(", "),
        );
      const failures = rt.notifyStore.recentFailures(1);
      if (failures.length)
        console.log(`alerts         last delivery failed: ${failures[0].channel} — ${failures[0].detail}`);
      const cloudCfg = rt.notifyStore.load().cloud;
      if (cloudCfg?.enabled) {
        if (process.env[cloudCfg.keyEnv]) {
          const who = await cloudWhoami(cloudCfg);
          console.log(
            who.ok
              ? `cloud          connected as ${who.workspace ?? "your workspace"}`
              : `cloud          ${hostOfUrl(cloudCfg.url)} — ${who.detail}`,
          );
        } else {
          console.log(`cloud          ${hostOfUrl(cloudCfg.url)} — ${cloudCfg.keyEnv} is NOT set, nothing will send`);
        }
      }
      printWarnings(policyWarnings(p));
      break;
    }

    case "agents": {
      const names = listAgents(stateDir);
      if (!names.length) {
        console.log(`no agents in ${stateDir} yet. Start with:  ${CLI} init`);
        break;
      }
      for (const name of names) {
        const rt = agent(stateDir, name);
        const totals = rt.ledger.totals(name, 0);
        const mark = name === flags.agent ? "*" : " ";
        console.log(
          `${mark} ${name.padEnd(20)} ${fmtUsd(allowanceRemaining(rt)).padStart(9)} left · ` +
            `${fmtUsdSmart(totals.spendTotalMicro)} spent across ${totals.payments} payments`,
        );
      }
      console.log(`\nswitch with:  ${CLI} status --agent <name>`);
      break;
    }

    case "policy": {
      const [sub, ...rest] = args;
      if (sub === "presets") {
        if (flags.json) {
          console.log(JSON.stringify(Object.values(POLICY_PRESETS), null, 2));
          break;
        }
        for (const name of POLICY_PRESET_NAMES) {
          const pr = POLICY_PRESETS[name];
          const c = pr.config;
          console.log(
            `  ${name.padEnd(10)} budget $${c.totalBudgetUsd.toFixed(2)} · per-call $${c.perCallMaxUsd.toFixed(2)} · ` +
              `window $${c.windowLimitUsd.toFixed(2)}/${c.windowSeconds}s · approve $${c.requireApprovalAboveUsd.toFixed(2)}+`,
          );
          console.log(`             ${pr.summary}`);
        }
        console.log(`\napply one with:  ${CLI} policy preset <${POLICY_PRESET_NAMES.join("|")}>`);
        break;
      }

      const rt = agent(stateDir, flags.agent);
      const flagPatch = plainPolicyPatchFromFlags(flags);

      if (sub === "preset") {
        const presetName = rest[0];
        if (!presetName) {
          throw new UserError(`which preset? choose one of: ${POLICY_PRESET_NAMES.join(", ")}`);
        }
        const presetCfg = resolvePolicyPreset(presetName, rt.agentName);
        const { agentName: _agent, ...presetPatch } = presetCfg;
        const changes = applyPolicyPatch(rt, { ...presetPatch, ...flagPatch });
        console.log(`applied preset "${presetName.trim().toLowerCase()}" to ${rt.agentName}`);
        for (const line of changes) console.log(`  ${line}`);
        printWarnings(policyWarnings(rt.policy()));
        const pmode = readMode(stateDir);
        if (pmode.mode === "live" && pmode.network && isMainnet(pmode.network))
          console.log(`\n  ! REAL MONEY: this limit governs USDC on ${mainnetName(pmode.network) === "solana" ? "Solana" : "Base"} mainnet.`);
        break;
      }

      if (sub === "clone") {
        const sourceAgent = rest[0];
        if (!sourceAgent) throw new UserError(`which agent should we clone from? e.g.  ${CLI} policy clone research-agent --agent writer-agent`);
        if (sourceAgent === rt.agentName) {
          throw new UserError(`source and target agent are both "${sourceAgent}". Pass --agent <target-name>.`);
        }
        const before = rt.policy();
        const cloned = clonePolicy(stateDir, sourceAgent, rt.agentName);
        if (Object.keys(flagPatch).length) {
          rt.policyStore.save(flagPatch);
        }
        const after = rt.policy();
        const now = new Date().toISOString();
        const fields: PolicyField[] = [
          "totalBudgetUsd",
          "perCallMaxUsd",
          "windowLimitUsd",
          "windowSeconds",
          "requireApprovalAboveUsd",
          "allowHostSuffixes",
          "blockedHosts",
          "killSwitch",
        ];
        for (const f of fields) {
          if (JSON.stringify(before[f]) !== JSON.stringify(after[f])) {
            rt.ledger.append({ t: "policy_change", at: now, agent: rt.agentName, field: f, value: after[f] });
          }
        }
        console.log(`cloned policy from "${sourceAgent}" to "${rt.agentName}"`);
        console.log(
          `  budget $${cloned.totalBudgetUsd.toFixed(2)} · per-call $${cloned.perCallMaxUsd.toFixed(2)} · ` +
            `window $${cloned.windowLimitUsd.toFixed(2)}/${cloned.windowSeconds}s · approve $${cloned.requireApprovalAboveUsd.toFixed(2)}+`,
        );
        printWarnings(policyWarnings(after));
        break;
      }

      if (!sub && (flags.preset || Object.keys(flagPatch).length)) {
        const combined: Partial<RuntimePolicy> = {};
        if (flags.preset) {
          const { agentName: _agent, ...presetPatch } = resolvePolicyPreset(flags.preset, rt.agentName);
          Object.assign(combined, presetPatch);
        }
        Object.assign(combined, flagPatch);
        const changes = applyPolicyPatch(rt, combined);
        if (flags.preset) console.log(`applied preset "${flags.preset.trim().toLowerCase()}" to ${rt.agentName}`);
        if (changes.length) {
          for (const line of changes) console.log(`  ${line}`);
        } else {
          console.log(`no policy fields changed for ${rt.agentName}`);
        }
        printWarnings(policyWarnings(rt.policy()));
        const pmode = readMode(stateDir);
        if (pmode.mode === "live" && pmode.network && isMainnet(pmode.network))
          console.log(`\n  ! REAL MONEY: this limit governs USDC on ${mainnetName(pmode.network) === "solana" ? "Solana" : "Base"} mainnet.`);
        break;
      }

      if (!sub) {
        const p = rt.policy();
        if (flags.json) {
          console.log(JSON.stringify(p, null, 2));
          break;
        }
        for (const key of Object.keys(POLICY_FIELDS)) {
          if (key === "agentName") continue;
          console.log(`  ${key.padEnd(24)} ${describeValue(key, p[key as keyof typeof p])}`);
        }
        printWarnings(policyWarnings(p));
        break;
      }

      const resolvedField = resolvePolicyField(sub);
      if (!resolvedField || resolvedField === "agentName") {
        throw new UserError(
          `unknown limit "${sub}"\n` +
            `you can set: ${Object.keys(POLICY_FIELDS).filter((k) => k !== "agentName").join(", ")}\n` +
            `or use: ${CLI} policy presets | ${CLI} policy preset <name> | ${CLI} policy clone <agent>`,
        );
      }
      if (!rest.length) throw new UserError(`what should ${resolvedField} be? e.g.  ${CLI} policy ${resolvedField} <value>`);

      const before = rt.policy();
      const value = parsePolicyValue(resolvedField, rest.join(" "));
      rt.policyStore.save({ [resolvedField]: value });
      rt.ledger.append({ t: "policy_change", at: new Date().toISOString(), agent: rt.agentName, field: resolvedField, value });
      console.log(
        `${resolvedField}: ${describeValue(resolvedField, before[resolvedField])} → ${describeValue(resolvedField, value)}` +
          `   (takes effect on the agent's next call)`,
      );
      printWarnings(policyWarnings(rt.policy()));
      const pmode = readMode(stateDir, flags.agent);
      if (pmode.mode === "live" && pmode.network && isMainnet(pmode.network))
        console.log(`\n  ! REAL MONEY — this limit governs USDC on ${mainnetName(pmode.network) === "solana" ? "Solana" : "Base"} mainnet.`);
      break;
    }

    case "attest": {
      const [sub, target] = args;
      if (sub === "verify") {
        if (!target) throw new UserError(`which attestation file? e.g.  ${CLI} attest verify attestation.json [--on-chain]`);
        let rawJson: string;
        if (target === "-") {
          rawJson = fs.readFileSync(0, "utf8");
        } else if (target.trim().startsWith("{")) {
          rawJson = target;
        } else {
          if (!fs.existsSync(target)) throw new UserError(`attestation file not found: ${target}`);
          rawJson = fs.readFileSync(target, "utf8");
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawJson);
        } catch {
          throw new UserError(`attestation input is not valid JSON`);
        }
        const att =
          parsed && typeof parsed === "object" && "attestation" in parsed
            ? ((parsed as { attestation: SignedAttestation }).attestation)
            : (parsed as SignedAttestation);
        const verifyOpts = flags.onChain
          ? { onChain: { network: flags.network ?? readMode(stateDir).network ?? "base-sepolia", rpcUrl: flags.rpc } }
          : {};
        const result = await verifyAttestation(att, verifyOpts);
        if (flags.json) {
          console.log(JSON.stringify(result, null, 2));
          if (!result.valid) process.exitCode = 1;
          break;
        }
        if (!result.valid) {
          console.error(`INVALID  ${result.reason}`);
          process.exitCode = 1;
          break;
        }
        const s = result.summary;
        console.log(`VERIFIED EIP-712 attestation`);
        console.log(`signer          ${result.signer}`);
        console.log(`payments        ${s.payments} (${s.verifiableTxCount} with txHash)`);
        console.log(`spend           ${fmtUsdSmart(BigInt(s.spendTotalMicro))}`);
        console.log(`blocked         ${s.blocks}`);
        console.log(`distinct hosts  ${s.distinctHosts}`);
        if (result.onChain) {
          console.log(`on-chain        ${result.onChain.verified}/${result.onChain.checked} evidence txs verified`);
        }
        break;
      }

      const rt = agent(stateDir, flags.agent);
      const mode = readMode(stateDir, flags.agent);
      if (mode.mode === "live" && mode.network && family(mode.network) === "solana") {
        throw new UserError(`behavior attestation needs an EVM signer; this agent is on "${mode.network}". EIP-712 attestation is EVM-only in v1.`);
      }
      const { keyEnv, privateKey: pk } = requireLiveKey(stateDir, flags.agent, flags.keyEnv);
      const signer = await loadEvmAttestationSigner(pk);
      if (mode.mode === "live" && mode.address && signer.address.toLowerCase() !== mode.address.toLowerCase()) {
        throw new UserError(
          `${keyEnv} resolves to ${signer.address}, which does not match this directory's live wallet ${mode.address}`,
        );
      }

      if (flags.evidence) {
        console.error(
          `WARNING: --evidence includes raw on-chain transaction hashes (verifiableTxHashes). ` +
            `Anyone with this attestation can inspect those transactions on-chain and see your counterparties, exact amounts, and timing.`,
        );
      }

      let ttlSecs: number | undefined;
      if (flags.ttl !== undefined) {
        const ms = parseDuration(flags.ttl);
        if (ms === null || ms < 1000) throw new UserError(`--ttl must be a finite duration of at least 1s (e.g. 24h, 30d)`);
        ttlSecs = Math.round(ms / 1000);
      }

      const att = await attestFromLedger(signer, rt.ledger, signer.address, {
        ledgerKey: rt.agentName,
        includeEvidence: flags.evidence,
        ttlSecs,
        registryAgentId: flags.registryAgentId,
      });

      if (flags.out) {
        fs.writeFileSync(path.resolve(flags.out), JSON.stringify(att, null, 2) + "\n", "utf8");
      }

      let published: { id: string; url: string; templateUrl: string; initCommand: string; policy: PolicyTemplate } | undefined;
      if (flags.publish) {
        const cloudCfg = rt.notifyStore.load().cloud;
        const baseUrl = flags.cloudUrl ?? cloudCfg?.url ?? CLOUD_DEFAULT_URL;
        const keyEnv = cloudCfg?.keyEnv ?? CLOUD_ENV;
        const cloudKey = process.env[keyEnv]?.trim() || undefined;
        const { template, scrubbedHosts } = scrubPolicyTemplate(rt.policy());
        if (scrubbedHosts.length) {
          console.error(`Note: scrubbed private hosts from shared policy template: ${scrubbedHosts.join(", ")}`);
        }
        published = await publishProof(baseUrl, cloudKey, {
          attestation: att,
          policy: template,
          agentName: rt.agentName,
          network: mode.network,
        });
      }

      if (flags.json) {
        console.log(JSON.stringify(published ? { attestation: att, proof: published } : att, null, 2));
        break;
      }

      const s = att.summary;
      console.log(`SIGNED EIP-712 attestation`);
      console.log(`agent           ${rt.agentName} (${att.agent})`);
      console.log(`payments        ${s.payments} (${s.verifiableTxCount} verifiable txs)`);
      console.log(`spend           ${fmtUsdSmart(BigInt(s.spendTotalMicro))}`);
      console.log(`blocked         ${s.blocks}`);
      console.log(`distinct hosts  ${s.distinctHosts}`);
      console.log(`evidence        ${flags.evidence ? `${s.verifiableTxHashes?.length ?? 0} tx hashes included` : "counts only (pass --evidence to include tx hashes)"}`);
      console.log(`expires         ${new Date(att.expiresAt * 1000).toISOString()}`);
      console.log(`digest          ${att.digest}`);
      if (flags.out) console.log(`saved           ${path.resolve(flags.out)}`);
      if (published) {
        console.log(`\nproof page      ${published.url}`);
        console.log(`template json   ${published.templateUrl}`);
        console.log(`clone command   ${published.initCommand}`);
      } else {
        console.log(`\nprint full json: ${CLI} attest --json${flags.evidence ? " --evidence" : ""}`);
        console.log(`publish proof:   ${CLI} attest --publish${flags.evidence ? " --evidence" : ""}`);
      }
      break;
    }

    case "approvals": {
      const rt = agent(stateDir, flags.agent);
      const pending = rt.approvals.pending();
      const grants = rt.approvals.activeGrants();
      if (!pending.length && !grants.length) {
        console.log("no payments waiting on you, and no live grants");
        break;
      }
      for (const r of pending) {
        console.log(`${fmtUsdSmart(BigInt(r.amountMicro))} → ${shortPath(r.url)}   (asked ${ago(r.at)})`);
        console.log(`    approve: ${CLI} approve ${r.id}    ·    deny: ${CLI} deny ${r.id}\n`);
      }
      if (grants.length) {
        console.log(`live grants — spending you have already said yes to:`);
        for (const g of grants) {
          const expiry = g.expiresAt ? `expires ${describeDuration(Math.max(0, Date.parse(g.expiresAt) - Date.now()))} from now` : "never expires";
          console.log(`  ${fmtUsdSmart(rt.approvals.remainingMicro(g))} left for ${g.host}   (${expiry})`);
        }
      }
      break;
    }

    case "approve":
    case "deny": {
      const id = args[0];
      if (!id) throw new UserError(`which one? list them with:  ${CLI} approvals`);
      const rt = agent(stateDir, flags.agent);
      const req = rt.approvals.pending().find((r) => r.id === id);
      const expiresInMs = flags.expires === undefined ? DEFAULT_GRANT_TTL_MS : parseDuration(flags.expires);
      const budgetMicro = flags.budget === undefined ? undefined : usd(flags.budget);
      if (!decideApproval(rt, id, cmd === "approve", { expiresInMs, budgetMicro }))
        throw new UserError(`no payment is waiting under id "${id}" — list them with: ${CLI} approvals`);
      if (cmd === "approve") {
        const covers = budgetMicro ?? BigInt(req?.amountMicro ?? "0");
        console.log(`approved ${fmtUsdSmart(BigInt(req?.amountMicro ?? "0"))} to ${req?.host ?? "that site"}.`);
        console.log(
          `this grant covers ${fmtUsdSmart(covers)} of spending to ${req?.host ?? "that host"}` +
            `${expiresInMs === null ? " and never expires" : ` for the next ${describeDuration(expiresInMs)}`}, then it stops.`,
        );
        console.log(`nothing has moved yet — the agent completes this payment on its next attempt.`);
      } else {
        console.log(`denied. The agent will keep being blocked on that payment.`);
      }
      break;
    }

    case "audit": {
      const rt = agent(stateDir, flags.agent);
      const events = rt.ledger.read();
      if (flags.json) {
        for (const e of events) console.log(JSON.stringify(e));
        break;
      }
      if (!events.length) {
        console.log(`nothing has happened yet. Start with:  ${CLI} topup 5.00`);
        break;
      }
      for (const e of events) console.log(auditLine(e));
      console.log(`\n${events.length} entries · full machine-readable log: ${CLI} audit --json`);
      break;
    }

    case "channels": {
      const store = new ChannelStore(stateDir);
      const [sub, id] = args;

      if (flags.seller) {
        if (sub !== "sweep") throw new UserError("--seller supports channels sweep only");
        const network = flags.network;
        if (!network || !solanaNetworkInfo(network))
          throw new UserError("seller sweep needs an explicit --network solana-devnet or --network solana");
        await confirmMainnet(network, flags.yes);
        const feeRaw = process.env.SELLER_FEE_PAYER_KEY?.trim();
        const authRaw = process.env.SELLER_AUTHORIZER_KEY?.trim();
        if (!feeRaw || !authRaw)
          throw new UserError("seller sweep needs SELLER_FEE_PAYER_KEY and SELLER_AUTHORIZER_KEY in the environment");
        const operator = await createSolanaUptoOperator({
          network, rpcUrl: flags.rpc, stateDir: flags.sellerStateDir,
          feePayerSecret: normalizeSolanaKey(feeRaw), receiverAuthorizerSecret: normalizeSolanaKey(authRaw),
          cleanupIntervalSecs: false,
        });
        try {
          const report = await operator.sweep();
          if (flags.json) console.log(JSON.stringify(report));
          else {
            console.log(`seller cleanup: ${report.closed.length} closed/distributed, ${report.reclaimed.reduce((n, r) => n + r.channelIds.length, 0)} rent accounts reclaimed, ${report.pending} pending`);
            for (const error of report.errors) console.error(`  ${error.channelId ?? "cleanup"}: ${error.error}`);
          }
          if (report.errors.length) process.exitCode = 1;
        } finally { await operator.stop(); }
        break;
      }

      if (!sub || sub === "list") {
        const rows = store.list(flags.agent);
        if (flags.json) {
          for (const c of rows) console.log(JSON.stringify(c));
          break;
        }
        if (!rows.length) {
          console.log(`no Solana payment channels yet — they appear when an agent pays an x402 \`upto\` seller.`);
          break;
        }
        console.log(`  status     deposit   settled    refund   age    host`);
        for (const c of rows) {
          console.log(
            `  ${c.status.padEnd(9)} ${fmtUsdSmart(BigInt(c.depositMicro)).padStart(8)} ` +
              `${fmtUsdSmart(BigInt(c.settledMicro)).padStart(9)} ${fmtUsdSmart(BigInt(c.refundMicro)).padStart(9)} ` +
              `${ago(c.at).padStart(5)}  ${c.host}`,
          );
        }
        const escrowed = store.escrowedMicro(flags.agent);
        console.log(`\n${rows.length} channel(s) · ${fmtUsd(escrowed)} still in escrow`);
        break;
      }

      if (sub !== "reconcile" && sub !== "reclaim" && sub !== "sweep")
        throw new UserError(`unknown channels command "${sub}" — try: list, reconcile, reclaim <id>, sweep`);

      const mode = readMode(stateDir, flags.agent);
      if (mode.mode !== "live" || family(mode.network ?? "") !== "solana")
        throw new UserError(
          `\`${CLI} channels ${sub}\` reads the Solana chain — run it on a Solana live wallet ` +
            `(\`${CLI} init --live --network solana-devnet\`).`,
        );
      const sinfo = solanaNetworkInfo(mode.network!)!;
      const rpcUrl = mode.rpcUrl ?? sinfo.defaultRpc;

      const notifiers = new Map<string, Notifier>();
      const notifierFor = (name: string): Notifier => {
        let n = notifiers.get(name);
        if (!n) notifiers.set(name, (n = new Notifier(new NotifyStore(stateDir, name), name, undefined, { network: mode.network, mode: "live" })));
        return n;
      };
      const lockPath = path.join(stateDir, "allowance.lock");
      const lock = <T,>(fn: () => T | Promise<T>) => withLock(lockPath, fn);

      if (sub === "reconcile") {
        const changes = await reconcileAndNotify(
          solanaAccountRpc(rpcUrl),
          store,
          (phase, rec) => notifierFor(rec.agent).channel(phase, rec),
          { agent: flags.agent, lock, network: mode.network },
        );
        if (!changes.length) {
          const unresolved = store.active(flags.agent).length;
          console.log(unresolved ? `${unresolved} channel(s) still unresolved; escrow remains held until a finalized outcome is available.`
            : `all channels already resolved — nothing changed.`);
          break;
        }
        for (const c of changes) console.log(`  ${c.channelId.slice(0, 12)}…  ${c.from} → ${c.to}`);
        console.log(`\n${changes.length} channel(s) updated from the chain.`);
        break;
      }

      if (sub === "reclaim" || sub === "sweep") {
        const { privateKey: key } = requireLiveKey(stateDir, flags.agent, flags.keyEnv);
        const signer = solanaSigner(normalizeSolanaKey(key));

        let targets;
        if (sub === "reclaim") {
          if (!id) throw new UserError(`which channel? e.g.  ${CLI} channels reclaim <channelId>`);
          const rec = store.get(id);
          if (!rec) throw new UserError(`no channel ${id} in the store`);
          targets = [rec];
        } else {
          await reconcileAndNotify(
            solanaAccountRpc(rpcUrl),
            store,
            (phase, rec) => notifierFor(rec.agent).channel(phase, rec),
            { agent: flags.agent, lock, network: mode.network },
          );
          targets = store.dueForReclaim(flags.agent);
          if (!targets.length) {
            console.log(`no orphaned channels are past their withdraw delay — nothing to reclaim.`);
            break;
          }
        }

        for (const rec of targets) {
          console.log(`reclaiming ${rec.channelId.slice(0, 12)}… (deposit ${fmtUsd(BigInt(rec.depositMicro))})`);
          const res = await reclaimChannel(rec, signer, { rpcUrl, network: mode.network });
          if (res.reclaimed) {
            const updated = await lock(() => store.markReclaimed(rec.channelId, res.refundMicro));
            notifierFor(updated.agent).channel("reclaimed", updated);
            console.log(`  done — ${fmtUsd(res.refundMicro)} returned · ${res.signatures.length} tx`);
          } else {
            console.log(`  skipped — ${res.note}`);
          }
        }
        break;
      }
      break;
    }

    case "notify": {
      const rt = agent(stateDir, flags.agent);
      const [sub, value] = args;

      if (!sub) {
        const c = rt.notifyStore.load();
        console.log(`webhook   ${c.webhookUrl ?? "not set"}`);
        if (c.email) {
          const provider = c.emailProvider ?? "resend";
          const envVar = providerEnvVar(provider);
          const key = process.env[envVar] ? "key found" : `${envVar} is NOT set — no mail will send`;
          console.log(`email     ${c.email}  (via ${provider}, from ${c.emailFrom ?? "wallie@resend.dev"}, ${key})`);
        } else {
          console.log(`email     not set`);
        }
        if (c.sms) {
          const ready = process.env.TWILIO_ACCOUNT_SID && process.env.TWILIO_AUTH_TOKEN;
          const from = c.smsFrom ?? process.env.TWILIO_FROM;
          console.log(
            `sms       ${c.sms}  (via twilio, from ${from ?? "no sender set"}, ` +
              `${ready ? "keys found" : "TWILIO_ACCOUNT_SID / TWILIO_AUTH_TOKEN are NOT set — no text will send"})`,
          );
        } else {
          console.log(`sms       not set`);
        }
        console.log(`push      ${c.pushTopic ? `${c.pushTopic} (via ntfy)` : "not set"}`);
        if (c.cloud?.enabled) {
          if (process.env[c.cloud.keyEnv]) {
            const who = await cloudWhoami(c.cloud);
            console.log(
              who.ok
                ? `cloud     connected as ${who.workspace ?? "your workspace"} (${hostOfUrl(c.cloud.url)})`
                : `cloud     ${hostOfUrl(c.cloud.url)} — ${who.detail}`,
            );
          } else {
            console.log(`cloud     ${hostOfUrl(c.cloud.url)} — ${c.cloud.keyEnv} is NOT set, nothing will send`);
          }
        } else {
          console.log(`cloud     not set`);
        }
        console.log(
          c.heartbeatUrl
            ? `heartbeat every ${c.heartbeatSeconds}s to ${hostOfUrl(c.heartbeatUrl)} while the dashboard runs`
            : `heartbeat not set — nothing tells you when this machine goes quiet`,
        );
        console.log(`telling you about`);
        console.log(`  spending  at ${c.thresholds.join("%, ")}% of the allowance`);
        console.log(`  blocks    ${c.onBlock ? "yes — every payment your rails refuse" : "no"}`);
        console.log(`  approvals ${c.onApproval ? "yes — every payment waiting on you" : "no"}`);
        if (!rt.notifyStore.configured())
          console.log(
            `\nnothing is set up, so nothing is sent. Start with:\n  ${CLI} notify webhook <url>\n` +
              `  ${CLI} notify email you@example.com\n  ${CLI} notify push ${rt.agentName}-alerts`,
          );
        const recent = rt.notifyStore.recentFailures(3);
        if (recent.length) {
          console.log(`\nalerts that did not arrive (the ledger is still the record):`);
          for (const f of recent) console.log(`  ${ago(f.at)}  ${f.channel}  ${f.detail}`);
        }
        break;
      }

      if (sub === "off") {
        rt.notifyStore.save({
          webhookUrl: undefined,
          email: undefined,
          sms: undefined,
          pushTopic: undefined,
          heartbeatUrl: undefined,
          cloud: undefined,
        });
        console.log(`alerts off — nothing will be sent`);
        break;
      }

      if (sub === "cloud") {
        if (!value)
          throw new UserError(
            `which workspace key? e.g.  ${CLI} notify cloud wk_live_...\n` +
              `It is in your Wallie Cloud welcome email. Or "${CLI} notify cloud off" to disconnect.`,
          );
        if (value === "off") {
          rt.notifyStore.save({ cloud: undefined });
          console.log(`cloud off — no events or heartbeats will be sent`);
          break;
        }
        if (!/^wk_(live|test)_[A-Za-z0-9]{8,}$/.test(value))
          throw new UserError(
            `"${value.slice(0, 12)}…" is not a Wallie Cloud workspace key — it should look like wk_live_…`,
          );
        rt.notifyStore.save({ cloud: { enabled: true, url: CLOUD_DEFAULT_URL, keyEnv: CLOUD_ENV } });
        console.log(`cloud set — every decision and a heartbeat go to ${hostOfUrl(CLOUD_DEFAULT_URL)}`);
        console.log(`\nThe key is never written to disk. Export it so the runtime can read it:`);
        console.log(`  export ${CLOUD_ENV}=${value}`);
        console.log(`\ncheck it now with:  ${CLI} notify test`);
        break;
      }

      if (sub === "sms") {
        if (!value) throw new UserError(`which number? e.g.  ${CLI} notify sms +31612345678`);
        if (value === "off") {
          rt.notifyStore.save({ sms: undefined });
          console.log(`sms alerts off`);
          break;
        }
        if (!/^\+[1-9]\d{6,14}$/.test(value))
          throw new UserError(`"${value}" is not an E.164 phone number — it should look like +31612345678`);
        rt.notifyStore.save({ sms: value, smsFrom: flags.from ?? rt.notifyStore.load().smsFrom });
        console.log(`sms set — alerts will text ${value}`);
        const missing = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"].filter((v) => !process.env[v]);
        if (missing.length) {
          console.log(`\nnothing will send yet: ${missing.join(" and ")} not set in your environment.`);
          console.log(`Get them from twilio.com, then:  export TWILIO_ACCOUNT_SID=... TWILIO_AUTH_TOKEN=...`);
        }
        if (!flags.from && !process.env.TWILIO_FROM)
          console.log(`\nno sender number yet: set TWILIO_FROM=+1... or pass --from +1...`);
        console.log(`check it now with:  ${CLI} notify test`);
        break;
      }

      if (sub === "push") {
        if (!value) throw new UserError(`which topic? e.g.  ${CLI} notify push ${rt.agentName}-alerts`);
        if (value === "off") {
          rt.notifyStore.save({ pushTopic: undefined });
          console.log(`push alerts off`);
          break;
        }
        if (/^https?:\/\//.test(value)) {
          try {
            new URL(value);
          } catch {
            throw new UserError(`"${value}" is not a URL`);
          }
        } else if (!/^[A-Za-z0-9_-]{3,64}$/.test(value)) {
          throw new UserError(`"${value}" is not a usable ntfy topic — letters, numbers, - and _ only`);
        }
        rt.notifyStore.save({ pushTopic: value });
        console.log(`push set — alerts go to ${/^https?:\/\//.test(value) ? value : `ntfy.sh/${value}`}`);
        console.log(`Install the ntfy app, subscribe to that topic, and it lands on your lock screen.`);
        console.log(`Anyone who knows the topic name can read it — pick something unguessable.`);
        console.log(`check it now with:  ${CLI} notify test`);
        break;
      }

      if (sub === "heartbeat") {
        if (!value)
          throw new UserError(
            `which URL? e.g.  ${CLI} notify heartbeat https://hc-ping.com/<uuid>\n` +
              `An outside monitor pings you when this stops arriving — which is the only way to hear about it when this machine is off.`,
          );
        if (value === "off") {
          rt.notifyStore.save({ heartbeatUrl: undefined });
          console.log(`heartbeat off`);
          break;
        }
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          throw new UserError(`"${value}" is not a URL — it should start with https://`);
        }
        if (parsed.protocol !== "https:" && parsed.hostname !== "localhost")
          throw new UserError(`the heartbeat URL must be https (got ${parsed.protocol}//)`);
        const seconds = args[2] ? Number(args[2]) : (rt.notifyStore.load().heartbeatSeconds ?? 60);
        if (!Number.isFinite(seconds) || seconds < 10) throw new UserError(`heartbeat interval must be at least 10 seconds`);
        rt.notifyStore.save({ heartbeatUrl: value, heartbeatSeconds: seconds });
        console.log(`heartbeat set — ${CLI} dashboard will ping ${parsed.host} every ${seconds}s while it runs`);
        console.log(`Point healthchecks.io, Cronitor or your own monitor at it and it will alert you when the pings stop.`);
        break;
      }

      if (sub === "webhook") {
        if (!value) throw new UserError(`which URL? e.g.  ${CLI} notify webhook https://hooks.slack.com/services/...`);
        if (value === "off") {
          rt.notifyStore.save({ webhookUrl: undefined });
          console.log(`webhook alerts off`);
          break;
        }
        let parsed: URL;
        try {
          parsed = new URL(value);
        } catch {
          throw new UserError(`"${value}" is not a URL — it should start with https://`);
        }
        if (parsed.protocol !== "https:" && parsed.hostname !== "localhost")
          throw new UserError(`webhooks must be https (got ${parsed.protocol}//) — alerts name what your agent pays for`);
        rt.notifyStore.save({ webhookUrl: value });
        console.log(`webhook set — every alert will POST to ${parsed.host}`);
        console.log(`check it now with:  ${CLI} notify test`);
        break;
      }

      if (sub === "email") {
        if (!value) throw new UserError(`which address? e.g.  ${CLI} notify email you@example.com`);
        if (value === "off") {
          rt.notifyStore.save({ email: undefined });
          console.log(`email alerts off`);
          break;
        }
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) throw new UserError(`"${value}" does not look like an email address`);
        const provider = (flags.via ?? rt.notifyStore.load().emailProvider ?? "resend") as "resend" | "postmark";
        if (provider !== "resend" && provider !== "postmark")
          throw new UserError(`--via must be resend or postmark, got "${provider}"`);
        rt.notifyStore.save({ email: value, emailProvider: provider, emailFrom: flags.from ?? rt.notifyStore.load().emailFrom });
        console.log(`email set — alerts go to ${value} via ${provider}`);
        const envVar = providerEnvVar(provider);
        if (!process.env[envVar]) {
          console.log(`\nnothing will send yet: ${envVar} is not set in your environment.`);
          console.log(`Get a key from ${provider === "resend" ? "resend.com" : "postmarkapp.com"}, then:`);
          console.log(`  export ${envVar}=...`);
        }
        if (!flags.from) console.log(`\nsending from the provider's shared address. Use --from you@yourdomain.com once you have verified a domain.`);
        console.log(`check it now with:  ${CLI} notify test`);
        break;
      }

      if (sub === "test") {
        const cfg = rt.notifyStore.load();
        if (!rt.notifyStore.configured() && !cfg.cloud?.enabled)
          throw new UserError(`nothing to test — set a channel first:  ${CLI} notify webhook <url>`);
        console.log(`sending one test alert on every configured channel…`);
        const results = await deliver(cfg, {
          event: "threshold",
          subject: `Test alert from ${rt.agentName}`,
          body:
            `This is ${CLI} checking that alerts reach you.\n\n` +
            `If you are reading this, you will also hear about: spending at ${cfg.thresholds.join("%, ")}%, ` +
            `every payment your rails refuse, and every payment waiting on your approval.`,
          data: { agent: rt.agentName, test: true },
        });
        if (cfg.cloud?.enabled) {
          const who = await cloudWhoami(cfg.cloud);
          results.push({
            channel: "cloud",
            ok: who.ok,
            detail: who.ok ? `connected as ${who.workspace ?? "your workspace"}` : who.detail,
            attempts: 1,
          });
        }
        let failed = false;
        for (const r of results) {
          const tries = r.attempts > 1 ? ` (${r.attempts} attempts)` : "";
          console.log(`  ${r.ok ? "delivered" : "FAILED   "}  ${r.channel.padEnd(8)} ${r.detail}${tries}`);
          if (!r.ok) failed = true;
        }
        if (failed) process.exitCode = 1;
        break;
      }

      throw new UserError(`unknown notify command "${sub}" — try: webhook, email, sms, push, cloud, heartbeat, test, off`);
    }

    case "pay": {
      const url = args[0];
      if (!url) throw new UserError(`which URL? e.g.  ${CLI} pay https://api.example.com/paid`);
      try {
        new URL(url);
      } catch {
        throw new UserError(`"${url}" is not a URL — it should start with https://`);
      }
      const method = (flags.method ?? (flags.body !== undefined ? "POST" : "GET")).toUpperCase();
      const init: RequestInit = { method };
      if (flags.body !== undefined) {
        init.body = flags.body;
        init.headers = { "Content-Type": "application/json" };
      }

      const mode = readMode(stateDir, flags.agent);
      let ctx;
      if (mode.mode === "live") {
        const { keyEnv, privateKey: key } = requireLiveKey(stateDir, flags.agent, flags.keyEnv);
        let live;
        try {
          live = await createLiveAgent({
            stateDir,
            agentName: flags.agent,
            privateKey: key,
            keyEnv,
            network: mode.network,
            rpcUrl: mode.rpcUrl,
          });
        } catch (e) {
          throw new UserError(e instanceof Error ? e.message : String(e));
        }
        ctx = live.ctx;
        console.log(describeMode(mode));
      } else {
        ctx = agent(stateDir, flags.agent).ctx;
      }

      const res = await payingFetch(ctx, url, init, flags.task ? { taskId: flags.task } : undefined);
      const preview = (s: string) => (s ? `\n${s.slice(0, 200)}${s.length > 200 ? "…" : ""}` : "");
      if (res.txHash || res.costMicro > 0n) {
        console.log(
          `PAID     ${fmtUsdSmart(res.costMicro)}  ${shortPath(url)}` +
            (res.txHash ? `  ${String(res.txHash).slice(0, 18)}…` : ""),
        );
        console.log(preview(res.raw).trimStart());
        process.exitCode = 0;
      } else if (res.blockedBy) {
        const label = RULE_LABELS[res.blockedBy.rule as keyof typeof RULE_LABELS] ?? res.blockedBy.rule;
        console.log(`BLOCKED  ${label}`);
        console.log(res.blockedBy.detail);
        process.exitCode = 2;
      } else if (res.error) {
        console.log(`ERROR    ${res.error}`);
        process.exitCode = 1;
      } else {
        console.log(`${res.ok ? "OK" : `HTTP ${res.status}`}   ${shortPath(url)} — no payment was required${preview(res.raw)}`);
        process.exitCode = res.ok ? 0 : 1;
      }
      break;
    }

    case "doctor": {
      const mode = readMode(stateDir, flags.agent);
      const lines: string[] = [];
      let bad = false;
      const ok = (label: string, detail: string) => lines.push(`  ok    ${label.padEnd(14)} ${detail}`);
      const warn = (label: string, detail: string) => lines.push(`  warn  ${label.padEnd(14)} ${detail}`);
      const fail = (label: string, detail: string) => {
        bad = true;
        lines.push(`  FAIL  ${label.padEnd(14)} ${detail}`);
      };

      const [maj, min] = process.versions.node.split(".").map(Number);
      if (maj > 20 || (maj === 20 && min >= 11)) ok("node", `v${process.versions.node}`);
      else fail("node", `v${process.versions.node} — the package needs Node ≥ 20.11 (running the TS sources needs Node 24)`);

      const liveFam = mode.mode === "live" && mode.network ? family(mode.network) : undefined;

      try {
        await import("viem/accounts");
        ok("viem", "installed — EVM signing available");
      } catch {
        (liveFam === "evm" ? fail : warn)("viem", "not installed — run `npm i viem` (needed only for EVM live networks)");
      }

      const sol = await probeSolanaLibs();
      if (sol.ok) ok("solana libs", sol.detail);
      else (liveFam === "solana" ? fail : warn)("solana libs", sol.detail);

      try {
        fs.accessSync(stateDir, fs.constants.W_OK);
        ok("state dir", stateDir);
      } catch {
        warn("state dir", `${stateDir} is missing or not writable — run \`${CLI} init\``);
      }

      ok("mode", describeMode(mode));

      if (mode.mode === "live") {
        const resolved = resolveAgentKey(stateDir, flags.agent, process.env, flags.keyEnv);
        if (liveFam === "solana") {
          if (resolved.privateKey)
            ok("wallet key", `${resolved.keyEnv} is set (read from the environment only, never stored)`);
          else fail("wallet key", `${resolved.keyEnv} is not set: ${describeSolanaKeyFormat(mode.network!)}`);

          const sinfo = solanaNetworkInfo(mode.network!)!;
          const rpc = mode.rpcUrl ?? sinfo.defaultRpc;
          if (mode.address) {
            try {
              const bal = await usdcBalanceMicroSolana(rpc, sinfo.mint, mode.address);
              ok("rpc", `${hostOfUrl(rpc)} reachable — wallet holds ${fmtUsd(bal)} USDC on ${mode.network}`);
            } catch (e) {
              warn("rpc", `${hostOfUrl(rpc)} unreachable: ${e instanceof Error ? e.message : String(e)} (spend falls back to the allowance)`);
            }
            try {
              const lamports = await solBalanceLamportsSolana(rpc, mode.address);
              const sol = Number(lamports) / 1e9;
              if (lamports >= 10_000_000n) ok("SOL for reclaim", `wallet holds ${sol.toFixed(4)} SOL`);
              else
                warn(
                  "SOL for reclaim",
                  `wallet holds ${sol.toFixed(4)} SOL — \`${CLI} channels reclaim\` needs ~0.01 SOL for fees`,
                );
            } catch {
            }
          }

          if (flags.seller) {
            const t = await checkTreasuryAta(mode.network!, rpc);
            if (t.ok) ok("seller: treasury", t.detail);
            else warn("seller: treasury", t.detail);
          }
        } else {
          if (resolved.privateKey)
            ok("wallet key", `${resolved.keyEnv} is set (read from the environment only, never stored)`);
          else fail("wallet key", `${resolved.keyEnv} is not set; export ${resolved.keyEnv}=0x... before you can pay`);

          const info = mode.network ? NETWORKS[mode.network] : undefined;
          const rpc = mode.rpcUrl ?? (mode.network ? RPC_DEFAULTS[mode.network] : undefined);
          if (!info) fail("network", `unknown network "${mode.network}"`);
          else if (!rpc) warn("rpc", `no RPC for ${mode.network} — the wallet balance will be unreadable`);
          else if (mode.address) {
            try {
              const bal = await usdcBalanceMicro(rpc, info.usdc, mode.address);
              ok("rpc", `${hostOfUrl(rpc)} reachable — wallet holds ${fmtUsd(bal)} USDC on ${mode.network}`);
            } catch (e) {
              warn("rpc", `${hostOfUrl(rpc)} unreachable: ${e instanceof Error ? e.message : String(e)} (spend falls back to the allowance)`);
            }
          }
        }
      }

      const cfg = new NotifyStore(stateDir, flags.agent).load();
      if (cfg.email) {
        const envVar = providerEnvVar(cfg.emailProvider ?? "resend");
        process.env[envVar]
          ? ok("email", `${cfg.email} — ${envVar} is set`)
          : warn("email", `${cfg.email} — ${envVar} is NOT set, no mail will send`);
      }
      if (cfg.sms) {
        const missing = ["TWILIO_ACCOUNT_SID", "TWILIO_AUTH_TOKEN"].filter((v) => !process.env[v]);
        missing.length
          ? warn("sms", `${cfg.sms} — ${missing.join(" and ")} NOT set, no text will send`)
          : ok("sms", `${cfg.sms} — Twilio keys set`);
      }

      if (cfg.cloud?.enabled) {
        if (!process.env[cfg.cloud.keyEnv]) {
          warn("cloud", `${cfg.cloud.keyEnv} is NOT set — nothing will reach ${hostOfUrl(cfg.cloud.url)}`);
        } else {
          const who = await cloudWhoami(cfg.cloud);
          who.ok
            ? ok("cloud", `connected as ${who.workspace ?? "your workspace"} (${hostOfUrl(cfg.cloud.url)})`)
            : warn("cloud", `${hostOfUrl(cfg.cloud.url)} — ${who.detail}`);
        }
      }

      console.log(lines.join("\n"));
      console.log(bad ? `\nSomething needs fixing above.` : `\nAll checks passed.`);
      if (bad) process.exitCode = 1;
      break;
    }

    case "demo": {
      const demoDir = flags.rest[0] ? path.resolve(flags.rest[0]) : path.resolve(".allowance-demo");
      await runDemo(demoDir);
      break;
    }

    case "dashboard": {
      const rt = agent(stateDir, flags.agent);
      const port = args[0] ? Number(args[0]) : flags.port;
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new UserError(`"${args[0]}" is not a port number`);
      try {
        await startDashboard(rt, port);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EADDRINUSE")
          throw new UserError(
            `port ${port} is already in use — another dashboard may already be running.\n` +
              `Try:  ${CLI} dashboard --port ${port + 1}`,
          );
        throw e;
      }
      const stopHeartbeat = startHeartbeat(rt.notifyStore.load(), rt.agentName);
      process.on("SIGINT", () => {
        stopHeartbeat();
        rt.stopHeartbeat?.();
        process.exit(0);
      });
      console.log(`dashboard → http://localhost:${port}`);
      console.log(`watching  ${stateDir}  (agent ${rt.agentName})`);
      console.log(`mode      ${describeMode(readMode(stateDir, flags.agent))}`);
      const hb = rt.notifyStore.load();
      if (hb.heartbeatUrl) console.log(`heartbeat pinging ${hostOfUrl(hb.heartbeatUrl)} every ${hb.heartbeatSeconds}s while this runs`);
      console.log(`the kill switch and approval buttons are protected by a local token in ${path.join(stateDir, "dashboard-token")}`);
      console.log(`press Ctrl-C to stop`);
      setInterval(() => undefined, 1 << 30);
      break;
    }

    default:
      throw new UserError(`unknown command "${cmd}" — run \`${CLI} --help\` to see what's available`);
  }
}

main().catch((e) => {
  if (e instanceof UserError || e instanceof PolicyValidationError || e instanceof TreasuryError) console.error(e.message);
  else console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
});

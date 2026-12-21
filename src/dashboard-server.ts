import crypto from "node:crypto";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import type { AllowanceRuntime } from "./wallet.ts";
import { decideApproval, allowanceRemaining, createAgent, listAgents } from "./wallet.ts";
import {
  POLICY_FIELDS,
  POLICY_PRESETS,
  PolicyValidationError,
  effectiveBudgetMicro,
  getPolicyPreset,
  policyWarnings,
  scrubPolicyTemplate,
  validatePolicyPatch,
  type PolicyField,
  type RuntimePolicy,
} from "./policy.ts";
import { describeMode, readMode, resolveAgentKey } from "./mode.ts";
import { computeTelemetry } from "./telemetry.ts";
import { CLI } from "./cli-name.ts";
import { family } from "./live.ts";
import { ChannelStore, reconcileAndNotify, reclaimChannel, solanaAccountRpc, type ChannelLock } from "./channels.ts";
import { CLOUD_DEFAULT_URL, CLOUD_ENV, Notifier } from "./notify.ts";
import { solanaNetworkInfo, solanaSigner, normalizeSolanaKey } from "./solana.ts";
import { withLock } from "./lock.ts";
import { attestFromLedger, summarize } from "./attestation.ts";

function ensureControlToken(stateDir: string): string {
  const file = path.join(stateDir, "dashboard-token");
  if (fs.existsSync(file)) {
    const existing = fs.readFileSync(file, "utf8").trim();
    if (existing) return existing;
  }
  const token = crypto.randomBytes(24).toString("hex");
  fs.writeFileSync(file, token, { mode: 0o600 });
  return token;
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => resolve(body));
  });
}

function json(res: http.ServerResponse, status: number, payload: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function describeAlerts(rt: AllowanceRuntime): string[] {
  const cfg = rt.notifyStore.load();
  const out: string[] = [];
  if (cfg.webhookUrl) {
    try {
      out.push(`webhook to ${new URL(cfg.webhookUrl).host}`);
    } catch {
      out.push("webhook");
    }
  }
  if (cfg.email) out.push(`email to ${cfg.email}`);
  if (cfg.sms) out.push(`sms to ${cfg.sms}`);
  if (cfg.pushTopic) out.push(`push to ${cfg.pushTopic}`);
  return out;
}

function stateFor(rt: AllowanceRuntime): unknown {
  const policy = rt.policy();
  const totals = rt.ledger.totals(rt.agentName, 0);
  const channelStore = new ChannelStore(rt.stateDir);
  const channelRows = channelStore.list(rt.agentName);
  const due = new Set(channelStore.dueForReclaim(rt.agentName).map((c) => c.channelId));
  const modeInfo = readMode(rt.stateDir, rt.agentName);
  const events = rt.ledger.read().filter((e) => e.agent === rt.agentName);
  return {
    agent: rt.agentName,
    address: rt.address,
    keyEnv: modeInfo.mode === "live" ? (modeInfo.keyEnv ?? null) : null,
    treasuryAddress: modeInfo.treasuryAddress ?? null,
    cli: CLI,
    alerts: describeAlerts(rt),
    alertFailures: rt.notifyStore.recentFailures(3),
    mode: rt.mode,
    network: describeMode(modeInfo),
    remainingMicro: allowanceRemaining(rt).toString(),
    fundedMicro: totals.topupsMicro.toString(),
    budgetMicro: effectiveBudgetMicro(policy, totals.topupsMicro).toString(),
    totalBudgetUsd: policy.totalBudgetUsd,
    perCallMaxUsd: policy.perCallMaxUsd,
    requireApprovalAboveUsd: policy.requireApprovalAboveUsd,
    windowLimitUsd: policy.windowLimitUsd,
    windowSeconds: policy.windowSeconds,
    allowHostSuffixes: policy.allowHostSuffixes,
    blockedHosts: policy.blockedHosts,
    killSwitch: policy.killSwitch,
    spendTotalMicro: totals.spendTotalMicro.toString(),
    topupsMicro: totals.topupsMicro.toString(),
    inFlightMicro: rt.reservations.total(rt.agentName).toString(),
    escrowedMicro: channelStore.escrowedMicro(rt.agentName).toString(),
    channels: channelRows.map((c) => ({
      channelId: c.channelId,
      host: c.host,
      status: c.status,
      depositMicro: c.depositMicro,
      settledMicro: c.settledMicro,
      refundMicro: c.refundMicro,
      withdrawDelay: c.withdrawDelay,
      at: c.at,
      reclaimable: due.has(c.channelId),
    })),
    warnings: policyWarnings(policy),
    approvals: rt.approvals.list(),
    grants: rt.approvals.activeGrants().map((g) => ({
      id: g.id,
      host: g.host,
      remainingMicro: rt.approvals.remainingMicro(g).toString(),
      expiresAt: g.expiresAt ?? null,
    })),
    telemetry: computeTelemetry(events),
    events,
  };
}

export function startDashboard(rt: AllowanceRuntime, port = 4030): Promise<{ server: http.Server; token: string }> {
  const htmlPath = path.join(import.meta.dirname ?? ".", "..", "public", "dashboard.html");
  const token = ensureControlToken(rt.stateDir);
  const html = fs.readFileSync(htmlPath, "utf8").replace("__ALLOWANCE_TOKEN__", token);
  const authorized = (req: http.IncomingMessage) => req.headers["x-allowance-token"] === token;

  const runtimes = new Map<string, AllowanceRuntime>([[rt.agentName, rt]]);
  const runtimeFor = (name: string): AllowanceRuntime => {
    let r = runtimes.get(name);
    if (!r) runtimes.set(name, (r = createAgent(rt.stateDir, name)));
    return r;
  };

  const agentNames = (): string[] => {
    const names = new Set(listAgents(rt.stateDir));
    names.add(rt.agentName);
    return [...names].sort();
  };

  const resolveRuntime = (name: string | undefined): AllowanceRuntime | undefined => {
    const target = name ?? rt.agentName;
    return agentNames().includes(target) ? runtimeFor(target) : undefined;
  };

  const channelCtx = (
    target: AllowanceRuntime,
  ): { store: ChannelStore; rpcUrl: string; network: string; notifier: Notifier; lock: ChannelLock } | null => {
    const m = readMode(target.stateDir, target.agentName);
    if (m.mode !== "live" || family(m.network ?? "") !== "solana" || !m.network) return null;
    const rpcUrl = m.rpcUrl ?? solanaNetworkInfo(m.network)?.defaultRpc;
    if (!rpcUrl) return null;
    const store = new ChannelStore(target.stateDir);
    const notifier = new Notifier(target.notifyStore, target.agentName, undefined, { network: m.network, mode: "live" });
    const lockPath = path.join(target.stateDir, "allowance.lock");
    const lock: ChannelLock = (fn) => withLock(lockPath, fn);
    return { store, rpcUrl, network: m.network, notifier, lock };
  };

  const lastReconcile = new Map<string, number>();
  const RECONCILE_EVERY_MS = 30_000;
  const maybeReconcile = (target: AllowanceRuntime): void => {
    const ctx = channelCtx(target);
    if (!ctx || !ctx.store.active(target.agentName).length) return;
    const now = Date.now();
    if (now - (lastReconcile.get(target.agentName) ?? 0) < RECONCILE_EVERY_MS) return;
    lastReconcile.set(target.agentName, now);
    void reconcileAndNotify(
      solanaAccountRpc(ctx.rpcUrl),
      ctx.store,
      (phase, rec) => ctx.notifier.channel(phase, rec),
      { agent: target.agentName, lock: ctx.lock, network: ctx.network },
    ).catch((e) => console.warn(`channel reconcile failed: ${e instanceof Error ? e.message : String(e)}`));
  };

  const reclaiming = new Set<string>();
  const startReclaim = (target: AllowanceRuntime, channelId: string): { ok: boolean; error?: string } => {
    if (reclaiming.has(channelId)) return { ok: true };
    const ctx = channelCtx(target);
    if (!ctx) return { ok: false, error: "channels are live only on a Solana live wallet" };
    const rec = ctx.store.get(channelId);
    if (!rec) return { ok: false, error: `no channel ${channelId} in the store` };
    const resolved = resolveAgentKey(target.stateDir, target.agentName);
    const key = resolved.privateKey;
    if (!key) return { ok: false, error: `${resolved.keyEnv} is not set in the dashboard's environment; reclaim needs the wallet key` };
    const signer = solanaSigner(normalizeSolanaKey(key));
    reclaiming.add(channelId);
    void reclaimChannel(rec, signer, { rpcUrl: ctx.rpcUrl, network: ctx.network })
      .then(async (result) => {
        if (result.reclaimed) {
          const updated = await ctx.lock(() => ctx.store.markReclaimed(channelId, result.refundMicro));
          ctx.notifier.channel("reclaimed", updated);
        }
      })
      .catch((e) => console.warn(`channel reclaim failed: ${e instanceof Error ? e.message : String(e)}`))
      .finally(() => reclaiming.delete(channelId));
    return { ok: true };
  };

  const server = http.createServer(async (req, res) => {
    const url = (req.url ?? "/").split("?")[0];

    if (url === "/api/state") {
      if (req.method !== "GET") return json(res, 405, { ok: false, error: `use GET for ${url}` });
      if (!authorized(req)) return unauthorized(res);
      const names = agentNames();
      const states: Record<string, unknown> = {};
      for (const name of names) {
        const target = runtimeFor(name);
        maybeReconcile(target);
        states[name] = stateFor(target);
      }
      return json(res, 200, {
        cli: CLI,
        selected: rt.agentName,
        agents: names,
        presets: Object.values(POLICY_PRESETS),
        states,
      });
    }

    if (url === "/api/policy") {
      if (req.method !== "POST") return json(res, 405, { ok: false, error: `use POST for ${url}` });
      if (!authorized(req)) return unauthorized(res);
      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
      } catch {
        return json(res, 400, { ok: false, error: "invalid JSON body" });
      }
      const agentArg = typeof payload.agent === "string" ? payload.agent : undefined;
      const target = resolveRuntime(agentArg);
      if (!target) return json(res, 400, { ok: false, error: `no such agent: ${agentArg}` });

      const merged: Record<string, unknown> = {};
      if (typeof payload.preset === "string" && payload.preset.trim()) {
        const preset = getPolicyPreset(payload.preset);
        if (!preset) {
          return json(res, 400, {
            ok: false,
            error: `unknown preset "${payload.preset}" (known: ${Object.keys(POLICY_PRESETS).join(", ")})`,
          });
        }
        Object.assign(merged, {
          ...preset.config,
          allowHostSuffixes: [...preset.config.allowHostSuffixes],
          blockedHosts: [...preset.config.blockedHosts],
        });
      }

      const explicitSource =
        payload.patch && typeof payload.patch === "object" && !Array.isArray(payload.patch)
          ? (payload.patch as Record<string, unknown>)
          : payload;
      for (const [k, v] of Object.entries(explicitSource)) {
        if (k === "agent" || k === "preset" || k === "patch" || k === "agentName") continue;
        merged[k] = v;
      }

      if (!Object.keys(merged).length) {
        return json(res, 400, { ok: false, error: "pass a preset or at least one policy field to update" });
      }

      try {
        validatePolicyPatch(merged);
      } catch (e) {
        return json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }

      const before = target.policy();
      target.policyStore.save(merged as Partial<RuntimePolicy>);
      const after = target.policy();
      const now = new Date().toISOString();
      for (const field of Object.keys(merged)) {
        if (!(field in POLICY_FIELDS)) continue;
        const f = field as PolicyField;
        if (JSON.stringify(before[f]) !== JSON.stringify(after[f])) {
          target.ledger.append({ t: "policy_change", at: now, agent: target.agentName, field: f, value: after[f] });
        }
      }
      return json(res, 200, {
        ok: true,
        agent: target.agentName,
        policy: after,
        warnings: policyWarnings(after),
      });
    }

    if (url === "/api/proof") {
      if (req.method !== "POST") return json(res, 405, { ok: false, error: `use POST for ${url}` });
      if (!authorized(req)) return unauthorized(res);
      let payload: { agent?: string; includeEvidence?: boolean; publish?: boolean; cloudUrl?: string };
      try {
        payload = JSON.parse((await readBody(req)) || "{}") as {
          agent?: string;
          includeEvidence?: boolean;
          publish?: boolean;
          cloudUrl?: string;
        };
      } catch {
        return json(res, 400, { ok: false, error: "invalid JSON body" });
      }
      const target = resolveRuntime(payload.agent);
      if (!target) return json(res, 400, { ok: false, error: `no such agent: ${payload.agent}` });

      const includeEvidence = Boolean(payload.includeEvidence);
      const publish = Boolean(payload.publish);
      const { template, scrubbedHosts } = scrubPolicyTemplate(target.policy());
      const mode = readMode(target.stateDir, target.agentName);
      const warning = includeEvidence
        ? "Including raw transaction hashes (--evidence) reveals counterparties, exact amounts, and timing on-chain."
        : undefined;
      const cliCommand = `${CLI} attest --publish${includeEvidence ? " --evidence" : ""}${target.agentName !== rt.agentName ? ` --agent ${target.agentName}` : ""}`;

      const resolvedKey = resolveAgentKey(target.stateDir, target.agentName);
      const rawKey = resolvedKey.privateKey;
      const isSolana = mode.mode === "live" && Boolean(mode.network) && family(mode.network!) === "solana";
      if (!rawKey || isSolana) {
        const summary = summarize(target.ledger, target.address, {
          ledgerKey: target.agentName,
          includeEvidence,
        });
        return json(res, 200, {
          ok: true,
          signed: false,
          published: false,
          agent: target.agentName,
          summary,
          policy: template,
          scrubbedHosts,
          cliCommand,
          ...(warning ? { warning } : {}),
          reason: isSolana
            ? `EIP-712 attestation requires an EVM wallet (this directory is on ${mode.network}).`
            : `${resolvedKey.keyEnv} is not set in the dashboard environment. Run the CLI command to sign and publish a verified proof.`,
        });
      }

      let signer: { address: string; signTypedData: (args: unknown) => Promise<string> };
      try {
        const viemAccounts = "viem/accounts";
        const mod = (await import(viemAccounts)) as {
          privateKeyToAccount: (key: `0x${string}`) => { address: string; signTypedData: (args: unknown) => Promise<string> };
        };
        const pk = (rawKey.startsWith("0x") ? rawKey : `0x${rawKey}`) as `0x${string}`;
        signer = mod.privateKeyToAccount(pk);
      } catch (e) {
        return json(res, 400, { ok: false, error: e instanceof Error ? e.message : String(e) });
      }

      const attestation = await attestFromLedger(signer, target.ledger, signer.address, {
        ledgerKey: target.agentName,
        includeEvidence,
      });

      if (!publish) {
        return json(res, 200, {
          ok: true,
          signed: true,
          published: false,
          agent: target.agentName,
          attestation,
          summary: attestation.summary,
          policy: template,
          scrubbedHosts,
          cliCommand,
          ...(warning ? { warning } : {}),
        });
      }

      const cloudCfg = target.notifyStore.load().cloud;
      const cloudUrl = (payload.cloudUrl?.trim() || cloudCfg?.url || CLOUD_DEFAULT_URL).replace(/\/+$/, "");
      const cloudKey = process.env[cloudCfg?.keyEnv ?? CLOUD_ENV]?.trim();
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (cloudKey) headers.Authorization = `Bearer ${cloudKey}`;
      let pubRes: Response;
      try {
        pubRes = await fetch(`${cloudUrl}/v1/proofs`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            attestation,
            policy: template,
            agentName: target.agentName,
            network: mode.network,
          }),
        });
      } catch (e) {
        return json(res, 502, {
          ok: false,
          error: `could not reach ${cloudUrl}/v1/proofs: ${e instanceof Error ? e.message : String(e)}`,
        });
      }
      const pubData = (await pubRes.json().catch(() => null)) as
        | { id?: string; url?: string; templateUrl?: string; initCommand?: string; policy?: unknown; error?: string }
        | null;
      if (!pubRes.ok || !pubData?.url) {
        return json(res, 502, {
          ok: false,
          error: pubData?.error ?? `proof publish failed (HTTP ${pubRes.status})`,
        });
      }
      return json(res, 200, {
        ok: true,
        signed: true,
        published: true,
        agent: target.agentName,
        proofId: pubData.id,
        proofUrl: pubData.url,
        templateUrl: pubData.templateUrl ?? `${pubData.url}.json`,
        initCommand: pubData.initCommand ?? `npx allowance-kit init --from ${pubData.url}`,
        attestation,
        summary: attestation.summary,
        policy: pubData.policy ?? template,
        scrubbedHosts,
        ...(warning ? { warning } : {}),
      });
    }

    if (url === "/api/channels") {
      if (req.method !== "POST") return json(res, 405, { ok: false, error: `use POST for ${url}` });
      if (!authorized(req)) return unauthorized(res);
      const { action, agent, channelId } = JSON.parse((await readBody(req)) || "{}") as {
        action?: string;
        agent?: string;
        channelId?: string;
      };
      const target = resolveRuntime(agent);
      if (!target) return json(res, 400, { ok: false, error: `no such agent: ${agent}` });
      const ctx = channelCtx(target);
      if (!ctx) return json(res, 400, { ok: false, error: "channels are live only on a Solana live wallet" });

      if (action === "reconcile") {
        const changes = await reconcileAndNotify(
          solanaAccountRpc(ctx.rpcUrl),
          ctx.store,
          (phase, rec) => ctx.notifier.channel(phase, rec),
          { agent: target.agentName, lock: ctx.lock, network: ctx.network },
        );
        return json(res, 200, { ok: true, changed: changes.length, agent: target.agentName });
      }
      if (action === "reclaim") {
        if (!channelId) return json(res, 400, { ok: false, error: "which channel? pass channelId" });
        const started = startReclaim(target, channelId);
        if (!started.ok) return json(res, 400, { ok: false, error: started.error });
        return json(res, 202, { ok: true, started: true, channelId, agent: target.agentName });
      }
      return json(res, 400, { ok: false, error: `unknown channels action: ${action}` });
    }

    if (url === "/api/kill") {
      if (req.method !== "POST") return json(res, 405, { ok: false, error: `use POST for ${url}` });
      if (!authorized(req)) return unauthorized(res);
      const { on, agent } = JSON.parse((await readBody(req)) || "{}") as { on?: boolean; agent?: string };
      const target = resolveRuntime(agent);
      if (!target) return json(res, 400, { ok: false, error: `no such agent: ${agent}` });
      const nextOn = Boolean(on);
      target.policyStore.save({ killSwitch: nextOn });
      target.ledger.append({
        t: "policy_change",
        at: new Date().toISOString(),
        agent: target.agentName,
        field: "killSwitch",
        value: nextOn,
      });
      return json(res, 200, { ok: true, killSwitch: nextOn, agent: target.agentName });
    }

    if (url === "/api/approvals") {
      if (req.method !== "POST") return json(res, 405, { ok: false, error: `use POST for ${url}` });
      if (!authorized(req)) return unauthorized(res);
      const { id, approve, agent } = JSON.parse((await readBody(req)) || "{}") as { id?: string; approve?: boolean; agent?: string };
      const target = resolveRuntime(agent);
      if (!target) return json(res, 400, { ok: false, error: `no such agent: ${agent}` });
      const req_ = id ? target.approvals.pending().find((r) => r.id === id) : undefined;
      if (!id || typeof approve !== "boolean" || !decideApproval(target, id, approve))
        return json(res, 400, { ok: false, error: "that payment is no longer waiting — it was already decided" });
      return json(res, 200, {
        ok: true,
        id,
        approved: approve,
        amountMicro: req_?.amountMicro ?? "0",
        host: req_?.host ?? "",
        agent: target.agentName,
      });
    }

    if (url.startsWith("/api/")) return json(res, 404, { ok: false, error: `no such endpoint: ${url}` });

    if (url !== "/") {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("not found");
      return;
    }

    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(html);
  });

  function unauthorized(res: http.ServerResponse): void {
    json(res, 401, { ok: false, error: "missing or invalid control token — restart the dashboard to pick up a fresh one" });
  }

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.removeListener("error", reject);
      resolve({ server, token });
    });
  });
}

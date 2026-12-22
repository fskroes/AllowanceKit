import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { scrubbedEnv } from "./env.ts";

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

export const VIEWPORTS = {
  desktop: { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false },
  phone: { width: 390, height: 844, deviceScaleFactor: 2, mobile: true },
};

export function findChrome(explicit?: string): string | null {
  if (explicit) return fs.existsSync(explicit) ? explicit : null;
  for (const candidate of CHROME_CANDIDATES) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const cacheDir = path.join(os.homedir(), "Library", "Caches", "ms-playwright");
  if (fs.existsSync(cacheDir)) {
    const dirs = fs.readdirSync(cacheDir).filter((d) => d.startsWith("chromium-")).sort().reverse();
    for (const dir of dirs) {
      const base = path.join(cacheDir, dir);
      for (const sub of fs.readdirSync(base)) {
        if (sub.startsWith("chrome-mac")) {
          const hit = path.join(base, sub, "Chromium.app", "Contents", "MacOS", "Chromium");
          if (fs.existsSync(hit)) return hit;
        }
      }
    }
  }
  return null;
}

export function chromeLaunchArgs(profileDir: string): string[] {
  return [
    "--headless=new",
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--disable-features=MacAppCodeSignClone",
    "--no-first-run",
    "--no-default-browser-check",
    "--hide-scrollbars",
    "--disable-background-networking",
    "--mute-audio",
    "about:blank",
  ];
}

type CdpListener = (method: string, params: Record<string, unknown>) => void;

class CdpClient {
  private ws: WebSocket;
  private nextId = 0;
  private pending = new Map<number, { resolve: (val: Record<string, unknown>) => void; reject: (err: Error) => void }>();
  private listeners = new Set<CdpListener>();

  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.addEventListener("message", (event) => {
      const msg = JSON.parse(String(event.data)) as {
        id?: number;
        result?: Record<string, unknown>;
        error?: { message?: string };
        method?: string;
        params?: Record<string, unknown>;
      };
      if (msg.id && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id)!;
        this.pending.delete(msg.id);
        if (msg.error) entry.reject(new Error(msg.error.message ?? "CDP error"));
        else entry.resolve(msg.result ?? {});
      } else if (msg.method) {
        for (const fn of this.listeners) fn(msg.method, msg.params ?? {});
      }
    });
  }

  on(fn: CdpListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  call(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<Record<string, unknown>> {
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout on ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close(): void {
    try { this.ws.close(); } catch {}
  }
}

export async function auditDashboardInChrome(baseUrl: string, artifactsDir: string) {
  const chromePath = findChrome(process.env.VERIFY_CHROME);
  if (!chromePath) return { ok: false, problems: ["Chrome binary not found"], detail: {} };

  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), "allowance-chrome-"));
  const logPath = path.join(artifactsDir, "chrome.log");
  const logFd = fs.openSync(logPath, "a");
  const proc = spawn(chromePath, chromeLaunchArgs(profileDir), {
    cwd: artifactsDir,
    env: scrubbedEnv({ BREAKPAD_DUMP_LOCATION: path.join(profileDir, "Crashpad") }),
    stdio: ["ignore", logFd, logFd],
    detached: true,
  });

  const stop = async (): Promise<void> => {
    try {
      if (proc.exitCode === null && proc.pid) {
        process.kill(-proc.pid, "SIGTERM");
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 3000);
          proc.once("exit", () => { clearTimeout(t); resolve(); });
        });
        if (proc.exitCode === null) process.kill(-proc.pid, "SIGKILL");
      }
    } catch {}
    try { fs.closeSync(logFd); } catch {}
    try { fs.rmSync(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch {}
  };

  try {
    const marker = path.join(profileDir, "DevToolsActivePort");
    const deadline = Date.now() + 20000;
    let port: string | null = null;
    while (Date.now() < deadline) {
      if (proc.exitCode !== null) throw new Error("Chrome exited early (see chrome.log)");
      if (fs.existsSync(marker)) {
        const lines = fs.readFileSync(marker, "utf8").trim().split(/\r?\n/);
        if (lines.length >= 2 && /^\d+$/.test(lines[0]!)) {
          port = lines[0]!;
          break;
        }
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!port) throw new Error("Chrome did not open DevToolsActivePort within 20s");

    let wsUrl: string | null = null;
    while (Date.now() < deadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/json/list`);
        if (res.ok) {
          const targets = (await res.json()) as Array<{ type?: string; webSocketDebuggerUrl?: string }>;
          const page = targets.find((t) => t.type === "page" && t.webSocketDebuggerUrl);
          if (page?.webSocketDebuggerUrl) {
            wsUrl = page.webSocketDebuggerUrl;
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!wsUrl) throw new Error("Chrome exposed no page target");

    const ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error("WebSocket error")), { once: true });
    });
    const cdp = new CdpClient(ws);
    await cdp.call("Page.enable");
    await cdp.call("Runtime.enable");
    await cdp.call("Network.enable");
    await cdp.call("Log.enable");

    const origin = new URL(baseUrl).origin;
    const problems: string[] = [];
    const detail: Record<string, unknown> = {};

    for (const [vpName, vp] of Object.entries(VIEWPORTS)) {
      const requests = new Map<string, { url: string; status: number | null; failed: string | null }>();
      const consoleErrors: string[] = [];
      const exceptions: string[] = [];
      let loaded = false;

      const unsub = cdp.on((method, params) => {
        if (method === "Network.requestWillBeSent") {
          const req = params.request as { url?: string } | undefined;
          requests.set(String(params.requestId), { url: req?.url ?? "", status: null, failed: null });
        } else if (method === "Network.responseReceived") {
          const rec = requests.get(String(params.requestId));
          const resp = params.response as { status?: number } | undefined;
          if (rec) rec.status = resp?.status ?? null;
        } else if (method === "Network.loadingFailed") {
          const rec = requests.get(String(params.requestId));
          if (rec && !params.canceled) rec.failed = String(params.errorText ?? "failed");
        } else if (method === "Runtime.consoleAPICalled" && params.type === "error") {
          const args = (params.args as Array<{ value?: unknown; description?: string }> | undefined) ?? [];
          consoleErrors.push(args.map((a) => String(a.value ?? a.description ?? "")).join(" ") || "console.error");
        } else if (method === "Runtime.exceptionThrown") {
          const d = params.exceptionDetails as { text?: string; exception?: { description?: string } } | undefined;
          exceptions.push(d?.exception?.description ?? d?.text ?? "uncaught exception");
        } else if (method === "Page.loadEventFired") {
          loaded = true;
        }
      });

      await cdp.call("Emulation.setDeviceMetricsOverride", vp);
      await cdp.call("Page.navigate", { url: `${baseUrl}/` });
      const end = Date.now() + 12000;
      while (!loaded && Date.now() < end) await new Promise((r) => setTimeout(r, 80));
      await new Promise((r) => setTimeout(r, 450));

      const evalRes = await cdp.call("Runtime.evaluate", {
        expression: `JSON.stringify({
          title: document.title.trim(),
          textLen: (document.body?.innerText || "").trim().length,
          scrollWidth: document.documentElement.scrollWidth,
          clientWidth: document.documentElement.clientWidth
        })`,
        returnByValue: true,
      });
      const resultObj = evalRes.result as { value?: string } | undefined;
      const info = JSON.parse(resultObj?.value ?? "{}") as {
        title?: string;
        textLen?: number;
        scrollWidth?: number;
        clientWidth?: number;
      };
      const shot = (await cdp.call("Page.captureScreenshot", { format: "png" })) as { data?: string };
      if (shot.data) {
        fs.writeFileSync(path.join(artifactsDir, `dashboard.${vpName}.png`), Buffer.from(shot.data, "base64"));
      }
      unsub();

      detail[vpName] = info;
      if (!info.title) problems.push(`${vpName}: empty <title>`);
      if ((info.textLen ?? 0) < 40) problems.push(`${vpName}: rendered text too short (${info.textLen ?? 0})`);
      if ((info.scrollWidth ?? 0) > (info.clientWidth ?? 0) + 2) {
        problems.push(`${vpName}: horizontal overflow (${info.scrollWidth} > ${info.clientWidth})`);
      }
      for (const err of consoleErrors) problems.push(`${vpName}: console error: ${err}`);
      for (const exc of exceptions) problems.push(`${vpName}: page exception: ${exc}`);
      for (const req of requests.values()) {
        let sameOrigin = false;
        try { sameOrigin = new URL(req.url).origin === origin; } catch {}
        if (!sameOrigin) continue;
        if (new URL(req.url).pathname === "/favicon.ico" && req.status === 404) continue;
        if (req.failed) problems.push(`${vpName}: local request failed (${req.url}): ${req.failed}`);
        else if (req.status !== null && req.status >= 400) {
          problems.push(`${vpName}: local request HTTP ${req.status} (${req.url})`);
        }
      }
    }

    cdp.close();
    return { ok: problems.length === 0, problems, detail };
  } catch (err) {
    return { ok: false, problems: [err instanceof Error ? err.message : String(err)], detail: {} };
  } finally {
    await stop();
  }
}

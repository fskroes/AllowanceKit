import fs from "node:fs";
import path from "node:path";

export const COVERED_BINS: Record<string, string> = {
  "allowance": "dist/cli.js",
  "allowance-kit": "dist/cli.js",
  "allowance-mcp": "dist/mcp-bin.js",
};

export const COVERED_CLI_COMMANDS: Record<string, string> = {
  "agents": "cli",
  "approvals": "cli",
  "approve": "cli",
  "attest": "cli",
  "audit": "cli",
  "channels": "cli",
  "dashboard": "dashboard",
  "demo": "cli",
  "deny": "cli",
  "doctor": "cli",
  "fund": "cli",
  "init": "cli",
  "notify": "cli",
  "pay": "cli",
  "policy": "cli",
  "status": "cli",
  "sweep": "cli",
  "topup": "cli",
};

export const COVERED_MCP_TOOLS: Record<string, string> = {
  "decide_approval": "mcp",
  "get_budget": "mcp",
  "list_channels": "mcp",
  "pay_fetch": "mcp",
  "reclaim_channel": "mcp",
  "report_outcome": "mcp",
};

export const COVERED_DASHBOARD_ROUTES: Record<string, string> = {
  "/": "dashboard",
  "/api/approvals": "dashboard",
  "/api/channels": "dashboard",
  "/api/kill": "dashboard",
  "/api/policy": "dashboard",
  "/api/proof": "dashboard",
  "/api/state": "dashboard",
};

function maskStringsAndComments(source: string): { clean: string; masked: string } {
  let clean = "";
  let masked = "";
  let i = 0;
  type Mode = "code" | "line" | "block" | "single" | "double" | "template" | "regex";
  let mode: Mode = "code";
  const exprBraces: number[] = [];
  let inRegexClass = false;
  let lastToken = "";

  const regexCanStart = (): boolean =>
    lastToken === "" ||
    "([{:;,=!&|?+-*%^~<>".includes(lastToken) ||
    ["return", "throw", "case", "typeof", "void", "delete", "in", "of", "await", "yield"].includes(lastToken);

  while (i < source.length) {
    const ch = source[i]!;
    const next = source[i + 1] ?? "";
    if (mode === "code") {
      if (ch === "/" && next === "/") {
        mode = "line";
        clean += "  ";
        masked += "  ";
        i += 2;
        continue;
      }
      if (ch === "/" && next === "*") {
        mode = "block";
        clean += "  ";
        masked += "  ";
        i += 2;
        continue;
      }
      if (ch === "/" && regexCanStart()) {
        mode = "regex";
        inRegexClass = false;
        clean += ch;
        masked += " ";
        i += 1;
        continue;
      }
      if (ch === "'") {
        mode = "single";
        clean += ch;
        masked += ch;
        lastToken = "lit";
        i += 1;
        continue;
      }
      if (ch === '"') {
        mode = "double";
        clean += ch;
        masked += ch;
        lastToken = "lit";
        i += 1;
        continue;
      }
      if (ch === "`") {
        mode = "template";
        clean += ch;
        masked += ch;
        lastToken = "lit";
        i += 1;
        continue;
      }
      if (ch === "{" && exprBraces.length > 0) {
        exprBraces[exprBraces.length - 1] = exprBraces[exprBraces.length - 1]! + 1;
        clean += ch;
        masked += " ";
        lastToken = "{";
        i += 1;
        continue;
      }
      if (ch === "}" && exprBraces.length > 0) {
        if (exprBraces[exprBraces.length - 1] === 0) {
          exprBraces.pop();
          mode = "template";
          clean += ch;
          masked += " ";
          lastToken = "lit";
          i += 1;
          continue;
        }
        exprBraces[exprBraces.length - 1] = exprBraces[exprBraces.length - 1]! - 1;
        clean += ch;
        masked += " ";
        lastToken = "}";
        i += 1;
        continue;
      }
      if (/[A-Za-z_$]/.test(ch)) {
        let j = i + 1;
        while (j < source.length && /[A-Za-z0-9_$]/.test(source[j]!)) j += 1;
        const word = source.slice(i, j);
        clean += word;
        masked += word;
        lastToken = word;
        i = j;
        continue;
      }
      if (!/\s/.test(ch)) {
        lastToken = ch;
      }
      clean += ch;
      masked += ch;
      i += 1;
    } else if (mode === "regex") {
      if (ch === "\\" && i + 1 < source.length) {
        clean += ch + next;
        masked += "  ";
        i += 2;
        continue;
      }
      if (ch === "[") inRegexClass = true;
      else if (ch === "]") inRegexClass = false;
      else if (ch === "/" && !inRegexClass) {
        mode = "code";
        lastToken = "lit";
      }
      clean += ch;
      masked += ch === "\n" ? "\n" : " ";
      i += 1;
    } else if (mode === "line") {
      if (ch === "\n") {
        mode = "code";
        clean += "\n";
        masked += "\n";
      } else {
        clean += " ";
        masked += " ";
      }
      i += 1;
    } else if (mode === "block") {
      if (ch === "*" && next === "/") {
        mode = "code";
        clean += "  ";
        masked += "  ";
        i += 2;
      } else {
        clean += ch === "\n" ? "\n" : " ";
        masked += ch === "\n" ? "\n" : " ";
        i += 1;
      }
    } else if (mode === "single" || mode === "double") {
      const q = mode === "single" ? "'" : '"';
      if (ch === "\\" && i + 1 < source.length) {
        clean += ch + next;
        masked += next === "\n" ? " \n" : "  ";
        i += 2;
        continue;
      }
      clean += ch;
      if (ch === q) {
        mode = "code";
        masked += ch;
      } else {
        masked += ch === "\n" ? "\n" : " ";
      }
      i += 1;
    } else {
      if (ch === "\\" && i + 1 < source.length) {
        clean += ch + next;
        masked += next === "\n" ? " \n" : "  ";
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        exprBraces.push(0);
        mode = "code";
        lastToken = "{";
        clean += "${";
        masked += "  ";
        i += 2;
        continue;
      }
      clean += ch;
      if (ch === "`") {
        mode = "code";
        masked += ch;
      } else {
        masked += ch === "\n" ? "\n" : " ";
      }
      i += 1;
    }
  }
  return { clean, masked };
}

export function stripTsComments(source: string): string {
  return maskStringsAndComments(source).clean;
}

function extractSwitchCases(source: string, header: string, rel: string): { names: string[]; problems: string[] } {
  const { clean, masked } = maskStringsAndComments(source);
  const startIdx = masked.indexOf(header);
  if (startIdx === -1) return { names: [], problems: [`${rel}: cannot find '${header}'`] };
  const braceStart = masked.indexOf("{", startIdx);
  if (braceStart === -1) return { names: [], problems: [`${rel}: cannot find '{' after '${header}'`] };
  let depth = 0;
  let braceEnd = -1;
  for (let i = braceStart; i < masked.length; i++) {
    const ch = masked[i]!;
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        braceEnd = i;
        break;
      }
    }
  }
  if (braceEnd === -1) return { names: [], problems: [`${rel}: unterminated '${header}' block`] };

  const names: string[] = [];
  const problems: string[] = [];
  let innerDepth = 0;
  let lineNum = clean.slice(0, braceStart + 1).split("\n").length;
  for (let i = braceStart + 1; i < braceEnd; i++) {
    const ch = masked[i]!;
    if (ch === "\n") {
      lineNum += 1;
      continue;
    }
    if (ch === "{") {
      innerDepth += 1;
      continue;
    }
    if (ch === "}") {
      innerDepth -= 1;
      continue;
    }
    if (innerDepth === 0 && masked.startsWith("case", i) && !/\w/.test(masked[i - 1] ?? "") && /\s/.test(masked[i + 4] ?? "")) {
      const rest = clean.slice(i, braceEnd);
      const m = rest.match(/^case\s+["']([^"']+)["']\s*:/);
      if (!m || !m[1]) {
        const snippet = rest.split("\n")[0]?.trim() ?? "";
        problems.push(`${rel}:${lineNum}: cannot read CLI case name in '${snippet}'`);
      } else {
        names.push(m[1]);
      }
    }
  }
  if (!names.length) problems.push(`${rel}: '${header}' had no cases`);
  return { names: [...new Set(names)].sort(), problems };
}

function extractMcpTools(source: string, rel: string): { names: string[]; problems: string[] } {
  const { clean, masked } = maskStringsAndComments(source);
  const start = masked.indexOf("TOOL_DEFINITIONS");
  if (start === -1) return { names: [], problems: [`${rel}: cannot find TOOL_DEFINITIONS`] };
  const arrStart = masked.indexOf("[", start);
  if (arrStart === -1) return { names: [], problems: [`${rel}: cannot find TOOL_DEFINITIONS array`] };
  let bracketDepth = 0;
  let end = -1;
  for (let i = arrStart; i < masked.length; i++) {
    const ch = masked[i]!;
    if (ch === "[") bracketDepth += 1;
    else if (ch === "]") {
      bracketDepth -= 1;
      if (bracketDepth === 0) {
        end = i;
        break;
      }
    }
  }
  if (end === -1) return { names: [], problems: [`${rel}: unterminated TOOL_DEFINITIONS array`] };

  const names: string[] = [];
  const problems: string[] = [];
  let braceDepth = 0;
  for (let i = arrStart + 1; i < end; i++) {
    const ch = masked[i]!;
    if (ch === "{") {
      braceDepth += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth -= 1;
      continue;
    }
    if (braceDepth === 1 && masked.startsWith("name", i) && !/\w/.test(masked[i - 1] ?? "") && /^\s*:/.test(masked.slice(i + 4, i + 12))) {
      const rest = clean.slice(i, end);
      const m = rest.match(/^name\s*:\s*["']([^"']+)["']/);
      if (!m || !m[1]) problems.push(`${rel}: cannot read MCP tool name in '${rest.split("\n")[0]?.trim()}'`);
      else names.push(m[1]);
    }
  }
  if (!names.length) problems.push(`${rel}: TOOL_DEFINITIONS had no tool names`);
  return { names: [...new Set(names)].sort(), problems };
}

function extractDashboardRoutes(repoRoot: string): { names: string[]; problems: string[] } {
  const names: string[] = [];
  const problems: string[] = [];
  const pubDir = path.join(repoRoot, "public");
  if (fs.existsSync(pubDir)) {
    for (const entry of fs.readdirSync(pubDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith(".html")) {
        names.push(entry.name === "dashboard.html" ? "/" : `/${entry.name}`);
      }
    }
  }
  const srvPath = path.join(repoRoot, "src", "dashboard-server.ts");
  if (fs.existsSync(srvPath)) {
    const clean = stripTsComments(fs.readFileSync(srvPath, "utf8"));
    const lines = clean.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const calls = [...line.matchAll(/if\s*\(\s*url\s*===/g)];
      const hits = [...line.matchAll(/if\s*\(\s*url\s*===\s*["']([^"']+)["']/g)];
      if (calls.length !== hits.length) {
        problems.push(`src/dashboard-server.ts:${i + 1}: cannot read route in '${line.trim()}'`);
      }
      for (const m of hits) {
        if (m[1]) names.push(m[1]);
      }
    }
  }
  return { names: [...new Set(names)].sort(), problems };
}

export function discoverSurfaces(repoRoot: string) {
  const problems: string[] = [];
  const bins: Record<string, string> = {};
  let cliCommands: string[] = [];
  let mcpTools: string[] = [];
  let dashboardRoutes: string[] = [];

  const pkgPath = path.join(repoRoot, "package.json");
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as { bin?: Record<string, string> };
      for (const [k, v] of Object.entries(pkg.bin ?? {})) {
        bins[k] = v;
      }
    } catch (err) {
      problems.push(`package.json: cannot parse JSON (${err instanceof Error ? err.message : String(err)})`);
    }
  }

  const cliPath = path.join(repoRoot, "src", "cli.ts");
  if (fs.existsSync(cliPath)) {
    const res = extractSwitchCases(fs.readFileSync(cliPath, "utf8"), "switch (cmd)", "src/cli.ts");
    cliCommands = res.names;
    problems.push(...res.problems);
  }

  const mcpPath = path.join(repoRoot, "src", "mcp.ts");
  if (fs.existsSync(mcpPath)) {
    const res = extractMcpTools(fs.readFileSync(mcpPath, "utf8"), "src/mcp.ts");
    mcpTools = res.names;
    problems.push(...res.problems);
  }

  const dash = extractDashboardRoutes(repoRoot);
  dashboardRoutes = dash.names;
  problems.push(...dash.problems);

  return { bins, cliCommands, mcpTools, dashboardRoutes, problems };
}

export function checkCoverage(
  repoRoot: string,
  tables = {
    bins: COVERED_BINS,
    cli: COVERED_CLI_COMMANDS,
    mcp: COVERED_MCP_TOOLS,
    dashboard: COVERED_DASHBOARD_ROUTES,
  },
) {
  const discovered = discoverSurfaces(repoRoot);
  const problems = [...discovered.problems];

  const binNames = Object.keys(discovered.bins).sort();
  for (const name of binNames) {
    if (!Object.prototype.hasOwnProperty.call(tables.bins, name)) {
      problems.push(`bin '${name}' has no check in COVERED_BINS`);
    }
  }
  for (const name of Object.keys(tables.bins).sort()) {
    if (!Object.prototype.hasOwnProperty.call(discovered.bins, name)) {
      problems.push(`COVERED_BINS names '${name}' but package.json no longer defines it`);
    }
  }

  const cliSet = new Set(discovered.cliCommands);
  for (const cmd of discovered.cliCommands) {
    if (!Object.prototype.hasOwnProperty.call(tables.cli, cmd)) {
      problems.push(`CLI command '${cmd}' has no check in COVERED_CLI_COMMANDS`);
    }
  }
  for (const cmd of Object.keys(tables.cli).sort()) {
    if (!cliSet.has(cmd)) {
      problems.push(`COVERED_CLI_COMMANDS names '${cmd}' but src/cli.ts no longer defines it`);
    }
  }

  const mcpSet = new Set(discovered.mcpTools);
  for (const tool of discovered.mcpTools) {
    if (!Object.prototype.hasOwnProperty.call(tables.mcp, tool)) {
      problems.push(`MCP tool '${tool}' has no check in COVERED_MCP_TOOLS`);
    }
  }
  for (const tool of Object.keys(tables.mcp).sort()) {
    if (!mcpSet.has(tool)) {
      problems.push(`COVERED_MCP_TOOLS names '${tool}' but src/mcp.ts no longer defines it`);
    }
  }

  const dashSet = new Set(discovered.dashboardRoutes);
  for (const route of discovered.dashboardRoutes) {
    if (!Object.prototype.hasOwnProperty.call(tables.dashboard, route)) {
      problems.push(`dashboard route '${route}' has no check in COVERED_DASHBOARD_ROUTES`);
    }
  }
  for (const route of Object.keys(tables.dashboard).sort()) {
    if (!dashSet.has(route)) {
      problems.push(`COVERED_DASHBOARD_ROUTES names '${route}' but dashboard no longer defines it`);
    }
  }

  const surfaces =
    binNames.length + discovered.cliCommands.length + discovered.mcpTools.length + discovered.dashboardRoutes.length;
  if (surfaces === 0) problems.push("discovery found 0 surfaces");

  return {
    ok: problems.length === 0,
    detail: {
      surfaces,
      bins: binNames.length,
      cli: discovered.cliCommands.length,
      mcp: discovered.mcpTools.length,
      dashboard: discovered.dashboardRoutes.length,
    },
    problems,
    discovered,
  };
}

#!/usr/bin/env bun
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { render } from "ink";
import React from "react";
import { ProcessManager } from "./acp/manager";
import { AgentRegistry } from "./agents/registry";
import { defaultDbPath, SessionDb } from "./sessions/db";
import { SessionService } from "./sessions/service";
import type { ExecutionMode } from "./types";
import { App } from "./ui/App";
import { WorktreeManager } from "./workspace/worktree";

const LOOM_VERSION = "0.1.0";
const VALID_MODES: ExecutionMode[] = ["ask", "accept-edits", "auto", "plan"];

export type CliCommand =
  | {
      command: "run";
      resume: boolean;
      continueLatest?: boolean;
      resumeId?: string;
      agentId?: string;
      modelId?: string;
      mode?: ExecutionMode;
      worktree?: boolean;
    }
  | { command: "doctor" }
  | { command: "help" }
  | { command: "version" }
  | { command: "error"; message: string };

export interface DoctorOptions {
  registry?: AgentRegistry;
  worktreeManager?: WorktreeManager;
  cwd?: string;
  dbPath?: string;
  configPath?: string;
  write?: (text: string) => void;
}

/**
 * Parses CLI argv into structured commands for `loom`, `loom --resume [id]`, and `loom doctor`.
 */
export function parseCliArgs(argv: string[]): CliCommand {
  if (argv.length === 0) {
    return { command: "run", resume: false };
  }

  if (argv[0] === "doctor") {
    return { command: "doctor" };
  }

  let resume = false;
  let continueLatest = false;
  let resumeId: string | undefined;
  let agentId: string | undefined;
  let modelId: string | undefined;
  let mode: ExecutionMode | undefined;
  let worktree = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    if (arg === "--help" || arg === "-h") {
      return { command: "help" };
    }
    if (arg === "--version" || arg === "-v") {
      return { command: "version" };
    }
    if (arg === "doctor") {
      return { command: "doctor" };
    }
    if (arg === "--worktree" || arg === "-w") {
      worktree = true;
      continue;
    }
    if (arg === "--continue" || arg === "-c") {
      continueLatest = true;
      resume = true;
      continue;
    }
    if (arg === "--resume" || arg === "-r") {
      resume = true;
      const next = argv[i + 1];
      if (next && !next.startsWith("-")) {
        resumeId = next;
        i++;
      }
      continue;
    }
    if (arg.startsWith("--resume=")) {
      resume = true;
      const val = arg.slice("--resume=".length).trim();
      if (val) {
        resumeId = val;
      }
      continue;
    }
    if (arg === "--agent" || arg === "-a") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { command: "error", message: `Missing value for '${arg}'.` };
      }
      agentId = next;
      i++;
      continue;
    }
    if (arg === "--model" || arg === "-m") {
      const next = argv[i + 1];
      if (!next || next.startsWith("-")) {
        return { command: "error", message: `Missing value for '${arg}'.` };
      }
      modelId = next;
      i++;
      continue;
    }
    if (arg === "--mode") {
      const next = argv[i + 1];
      if (!next || !VALID_MODES.includes(next as ExecutionMode)) {
        return {
          command: "error",
          message: `Invalid mode '${next ?? ""}'. Valid modes: ${VALID_MODES.join(", ")}.`,
        };
      }
      mode = next as ExecutionMode;
      i++;
      continue;
    }

    return { command: "error", message: `Unknown argument '${arg}'. Run 'loomx --help'.` };
  }

  const result: CliCommand = { command: "run", resume };
  if (continueLatest) result.continueLatest = true;
  if (resumeId !== undefined) result.resumeId = resumeId;
  if (agentId !== undefined) result.agentId = agentId;
  if (modelId !== undefined) result.modelId = modelId;
  if (mode !== undefined) result.mode = mode;
  if (worktree) result.worktree = true;
  return result;
}

/**
 * Diagnoses environment prerequisites, SQLite state, git worktree capability, and ACP agents.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<number> {
  const cwd = options.cwd ?? process.cwd();
  const write = options.write ?? ((text: string) => process.stdout.write(text));
  const dbPath = options.dbPath ?? defaultDbPath();
  const configPath =
    options.configPath ?? join(homedir(), ".config", "loomx", "agents.json");

  const registry = options.registry ?? new AgentRegistry({ configPath });
  const worktreeManager = options.worktreeManager ?? new WorktreeManager();

  const agents = await registry.load();
  const gitBin = Bun.which("git");
  const isRepo = await worktreeManager.isGitRepo(cwd);
  const branch = isRepo ? await worktreeManager.getCurrentBranch(cwd).catch(() => null) : null;

  let sessionCount = 0;
  let dbError: string | null = null;
  let db: SessionDb | undefined;
  try {
    db = new SessionDb(dbPath);
    sessionCount = db.listSessions().length;
  } catch (err) {
    dbError = err instanceof Error ? err.message : String(err);
  } finally {
    db?.close();
  }

  const lines: string[] = [
    `loomx doctor (v${LOOM_VERSION})`,
    "",
    "Environment:",
    `  Bun:        ${Bun.version}`,
    `  CWD:        ${cwd}`,
    `  Git:        ${gitBin ? `✓ ${gitBin}` : "✕ git not found on PATH"}`,
    `  Repository: ${isRepo ? `✓ git repo${branch ? ` (branch: ${branch})` : ""}` : "· not a git repo (worktrees unavailable here)"}`,
    `  Sessions:   ${dbError ? `✕ ${dbError}` : `✓ ${sessionCount} saved (${dbPath})`}`,
    `  Config:     ${existsSync(configPath) ? `✓ ${configPath}` : `· no custom config (${configPath})`}`,
    "",
    "ACP Agents:",
  ];

  let availableCount = 0;
  for (const agent of agents) {
    if (agent.available) {
      availableCount++;
      const cmd = agent.command?.join(" ") ?? "(unknown)";
      lines.push(`  ✓ ${agent.id.padEnd(10)} ${agent.name} — ${cmd}`);
      if (agent.models.length > 0) {
        lines.push(`    models: ${agent.models.join(", ")}`);
      }
    } else {
      lines.push(`  ✕ ${agent.id.padEnd(10)} ${agent.name} — unavailable`);
      if (agent.installHint) {
        lines.push(`    hint: ${agent.installHint}`);
      }
    }
  }

  lines.push("");
  lines.push(
    availableCount > 0
      ? `Ready: ${availableCount}/${agents.length} agent(s) available.`
      : "No ACP agents available. Install at least one agent above to start Loomx.",
  );

  write(`${lines.join("\n")}\n`);
  return availableCount > 0 ? 0 : 1;
}

function formatCliHelp(): string {
  return [
    `loomx v${LOOM_VERSION} — Scrollback-first terminal ADE for ACP coding agents`,
    "",
    "Usage:",
    "  loomx                      Start a new session in the current directory",
    "  loomx --resume [id]        Open session picker or resume a specific session id",
    "  loomx doctor               Check installed ACP agents, git, and session DB",
    "",
    "Options:",
    "  -a, --agent <id>           Initial agent id (e.g. agy, opencode, claude)",
    "  -m, --model <id>           Initial model id",
    "      --mode <mode>          ask | accept-edits | auto | plan",
    "  -w, --worktree             Isolate new session in a git worktree",
    "  -c, --continue             Resume the most recent session in cwd",
    "  -r, --resume [id]          Open session picker or resume by id",
    "  -h, --help                 Show this help message",
    "  -v, --version              Show version",
  ].join("\n");
}

function pickInitialAgent(
  registry: AgentRegistry,
  requestedAgentId?: string,
): { agentId: string; modelId: string } | { error: string } {
  const agents = registry.list();
  if (requestedAgentId) {
    const requested = registry.get(requestedAgentId);
    if (!requested) {
      return {
        error: `Unknown agent '${requestedAgentId}'. Available: ${agents.map((a) => a.id).join(", ")}`,
      };
    }
    if (!requested.available) {
      return {
        error: `Agent '${requestedAgentId}' is not available.${requested.installHint ? ` ${requested.installHint}` : ""}`,
      };
    }
    return {
      agentId: requested.id,
      modelId: requested.defaultModel ?? requested.models[0] ?? "default",
    };
  }

  const firstAvailable = agents.find((a) => a.available);
  if (!firstAvailable) {
    return {
      error: "No available ACP agents found on PATH. Run 'loomx doctor' for setup instructions.",
    };
  }
  return {
    agentId: firstAvailable.id,
    modelId: firstAvailable.defaultModel ?? firstAvailable.models[0] ?? "default",
  };
}

export interface RunCliOptions {
  cwd?: string;
  dbPath?: string;
  configPath?: string;
  registry?: AgentRegistry;
  worktreeManager?: WorktreeManager;
  renderFn?: (
    node: React.ReactElement,
    options?: { exitOnCtrlC?: boolean },
  ) => {
    waitUntilExit: () => Promise<unknown>;
    unmount: () => void;
  };
}

/**
 * Main CLI entry point for running Loom interactively or running diagnostic subcommands.
 */
export async function runCli(
  argv: string[] = process.argv.slice(2),
  options: RunCliOptions = {},
): Promise<number> {
  const parsed = parseCliArgs(argv);

  if (parsed.command === "help") {
    process.stdout.write(`${formatCliHelp()}\n`);
    return 0;
  }

  if (parsed.command === "version") {
    process.stdout.write(`loomx v${LOOM_VERSION}\n`);
    return 0;
  }

  if (parsed.command === "error") {
    process.stderr.write(`Error: ${parsed.message}\n`);
    return 1;
  }

  if (parsed.command === "doctor") {
    return runDoctor();
  }

  const cwd = options.cwd ?? process.cwd();
  const registry = options.registry ?? new AgentRegistry({ configPath: options.configPath });
  await registry.load();

  const db = new SessionDb(options.dbPath);
  const processManager = new ProcessManager();
  const service = new SessionService({ db, registry, processManager });
  const worktreeManager = options.worktreeManager ?? new WorktreeManager();
  const renderApp = options.renderFn ?? render;

  const warnings: string[] = [];
  let initialSessionId: string;
  let openSessionsPicker = false;

  try {
    if (parsed.resume) {
      const saved = service.listSessions();
      let target = saved.find((s) => s.cwd === cwd) ?? saved[0];

      if (parsed.resumeId) {
        const matches = saved.filter(
          (s) => s.id === parsed.resumeId || s.id.startsWith(parsed.resumeId!),
        );
        if (matches.length === 0) {
          process.stderr.write(`Error: No saved session matching '${parsed.resumeId}'.\n`);
          return 1;
        }
        if (matches.length > 1) {
          process.stderr.write(
            `Error: Ambiguous session id prefix '${parsed.resumeId}'; matches ${matches.map((m) => m.id).join(", ")}.\n`,
          );
          return 1;
        }
        target = matches[0];
      } else if (!parsed.continueLatest && saved.length > 0) {
        openSessionsPicker = true;
      }

      if (target) {
        const resumed = await service.resumeSession(target.id);
        initialSessionId = resumed.session.id;
        warnings.push(...resumed.warnings);
        warnings.push(
          `Resumed session '${resumed.session.title}' (${resumed.session.id.slice(0, 8)}) via ${resumed.resumedVia}.`,
        );
      } else {
        const picked = pickInitialAgent(registry, parsed.agentId);
        if ("error" in picked) {
          process.stderr.write(`Error: ${picked.error}\n`);
          return 1;
        }
        const created = await service.createSession({
          cwd,
          activeAgentId: picked.agentId,
          activeModelId: parsed.modelId ?? picked.modelId,
          mode: parsed.mode ?? "ask",
        });
        initialSessionId = created.id;
        warnings.push("No saved sessions found; started a new session.");
      }
    } else {
      const picked = pickInitialAgent(registry, parsed.agentId);
      if ("error" in picked) {
        process.stderr.write(`Error: ${picked.error}\n`);
        return 1;
      }

      const sessionId = crypto.randomUUID();
      let sessionCwd = cwd;
      let worktreePath: string | null = null;
      let worktreeBranch: string | null = null;

      if (parsed.worktree) {
        if (!(await worktreeManager.isGitRepo(cwd))) {
          process.stderr.write(
            `Error: Cannot use --worktree because '${cwd}' is not a git repository.\n`,
          );
          return 1;
        }
        const repoRoot = (await worktreeManager.getRepoRoot(cwd)) ?? cwd;
        const wt = await worktreeManager.createWorktree(repoRoot, sessionId);
        sessionCwd = repoRoot;
        worktreePath = wt.worktreePath;
        worktreeBranch = wt.branchName;
      }

      const created = await service.createSession({
        id: sessionId,
        title: parsed.worktree ? `Worktree ${sessionId.slice(0, 6)}` : "Main Session",
        cwd: sessionCwd,
        activeAgentId: picked.agentId,
        activeModelId: parsed.modelId ?? picked.modelId,
        mode: parsed.mode ?? "ask",
        worktreePath,
        worktreeBranch,
      });
      initialSessionId = created.id;
    }

    const inkInstance = renderApp(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd,
        initialSessionId,
        initialPicker: openSessionsPicker ? "sessions" : undefined,
        initialWarnings: warnings,
        version: LOOM_VERSION,
      }),
      { exitOnCtrlC: false },
    );

    const onSignal = () => {
      inkInstance.unmount();
    };
    process.on("SIGINT", onSignal);
    process.on("SIGTERM", onSignal);

    try {
      await inkInstance.waitUntilExit();
    } finally {
      process.off("SIGINT", onSignal);
      process.off("SIGTERM", onSignal);
    }

    return 0;
  } finally {
    try {
      await service.shutdown();
    } finally {
      try {
        await processManager.shutdownAll();
      } finally {
        db.close();
      }
    }
  }
}

if (import.meta.main) {
  runCli()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`Fatal error: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 1;
    });
}

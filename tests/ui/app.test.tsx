import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { cleanup, render } from "ink-testing-library";
import React from "react";
import { AcpConnection } from "../../src/acp/client";
import { ProcessManager } from "../../src/acp/manager";
import { AgentRegistry } from "../../src/agents/registry";
import { parseCliArgs, runCli, runDoctor } from "../../src/index";
import { SessionDb } from "../../src/sessions/db";
import { SessionService } from "../../src/sessions/service";
import { createInitialSession, type PermissionRequest, type Session } from "../../src/types";
import { App } from "../../src/ui/App";
import { Composer } from "../../src/ui/Composer";
import { PermissionPrompt } from "../../src/ui/PermissionPrompt";
import { ScrollbackItem, ThoughtTailView, ToolCallView } from "../../src/ui/ScrollbackItem";
import { SessionStrip } from "../../src/ui/SessionStrip";
import { WorktreeManager } from "../../src/workspace/worktree";

const MOCK_AGENT_PATH = resolve(import.meta.dir, "../fixtures/mock-acp-agent.ts");

const tempDirs: string[] = [];
const servicesToCleanup: SessionService[] = [];
const dbsToCleanup: SessionDb[] = [];
const managersToCleanup: ProcessManager[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

function stripAnsi(text: string): string {
  return text.replace(/\u001b\[[0-9;]*[a-zA-Z]/g, "");
}

async function flushUi(ms = 25): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(
  predicate: () => boolean,
  timeoutMs = 4000,
  onTimeout?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await flushUi(20);
  }
  const detail = onTimeout ? `\n${onTimeout()}` : "";
  throw new Error(`Timed out waiting for condition after ${timeoutMs}ms${detail}`);
}

async function createTestRegistry(): Promise<AgentRegistry> {
  const bunBin = Bun.which("bun") ?? process.execPath;
  const registry = new AgentRegistry({
    configPath: "/nonexistent/loom-ui-test-agents.json",
    whichFn: (bin) => (bin === "bun" ? bunBin : null),
    presets: [
      {
        id: "agent-a",
        name: "Agent A",
        command: ["bun", "run", MOCK_AGENT_PATH],
        models: ["model-a", "mock-pro"],
        defaultModel: "model-a",
      },
      {
        id: "agent-b",
        name: "Agent B",
        command: ["bun", "run", MOCK_AGENT_PATH],
        models: ["model-b", "mock-pro"],
        defaultModel: "model-b",
      },
      {
        id: "codex",
        name: "Codex",
        requiresBinary: "codex",
        acpPackage: "@agentclientprotocol/codex-acp",
        models: ["o4-mini"],
        defaultModel: "o4-mini",
        installHint: "Install Codex CLI ('codex')",
      },
    ],
  });
  await registry.load();
  return registry;
}

async function initTempGitRepo(): Promise<string> {
  const repoDir = createTempDir("loom-ui-git");
  const run = async (args: string[]) => {
    const proc = Bun.spawn(["git", ...args], {
      cwd: repoDir,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
    });
    const exitCode = await proc.exited;
    if (exitCode !== 0) {
      const stderr = await new Response(proc.stderr).text();
      throw new Error(`git ${args.join(" ")} failed: ${stderr}`);
    }
  };
  await run(["init"]);
  await run(["config", "user.email", "loom@example.com"]);
  await run(["config", "user.name", "Loom Test"]);
  writeFileSync(join(repoDir, "README.md"), "# Loom\n");
  await run(["add", "README.md"]);
  await run(["commit", "-m", "initial"]);
  return repoDir;
}

afterEach(async () => {
  cleanup();
  await Promise.allSettled(servicesToCleanup.splice(0).map((s) => s.shutdown()));
  await Promise.allSettled(managersToCleanup.splice(0).map((m) => m.shutdownAll()));
  while (dbsToCleanup.length > 0) {
    dbsToCleanup.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("SessionStrip", () => {
  test("renders concurrent sessions with status indicators without wrapping onto multiple lines", () => {
    const sessions: Session[] = [
      {
        ...createInitialSession({
          id: "s1",
          title: "Main",
          cwd: "/repo",
          activeAgentId: "claude",
          activeModelId: "opus",
        }),
        status: "idle",
      },
      {
        ...createInitialSession({
          id: "s2",
          title: "Build",
          cwd: "/repo",
          activeAgentId: "agy",
          activeModelId: "gemini",
          worktreePath: "/tmp/wt-2",
          worktreeBranch: "loom/s2",
        }),
        status: "running",
      },
      {
        ...createInitialSession({
          id: "s3",
          title: "Deploy",
          cwd: "/repo",
          activeAgentId: "opencode",
          activeModelId: "sonnet",
        }),
        status: "needs-approval",
      },
      {
        ...createInitialSession({
          id: "s4",
          title: "Crash",
          cwd: "/repo",
          activeAgentId: "codex",
          activeModelId: "o3",
        }),
        status: "error",
      },
    ];

    const { lastFrame } = render(
      React.createElement(SessionStrip, {
        sessions,
        activeSessionId: "s1",
        maxWidth: 100,
      }),
    );

    const frame = stripAnsi(lastFrame() ?? "");
    const lines = frame.split("\n").filter((line) => line.trim().length > 0);
    expect(lines.length).toBe(1);
    expect(frame).toContain("●");
    expect(frame).toContain("idle");
    expect(frame).toContain("◐");
    expect(frame).toContain("running");
    expect(frame).toContain("!");
    expect(frame).toContain("approval");
    expect(frame).toContain("✕");
    expect(frame).toContain("error");
    expect(frame).toContain("claude/opus");
    expect(frame).toContain("wt");

    // Narrow viewport prioritizes active session #4 and urgent approval session #3
    const narrow = render(
      React.createElement(SessionStrip, {
        sessions,
        activeSessionId: "s4",
        maxWidth: 60,
      }),
    );
    const narrowFrame = stripAnsi(narrow.lastFrame() ?? "");
    const narrowLines = narrowFrame.split("\n").filter((line) => line.trim().length > 0);
    expect(narrowLines.length).toBe(1);
    expect(narrowFrame).toContain("#4 codex/o3");
    expect(narrowFrame).toContain("#3 opencode");
    expect(narrowFrame).toContain("+");
  });
});

describe("PermissionPrompt", () => {
  test("renders tool summary and triggers allow-once, allow-session, and deny on key presses", async () => {
    const request: PermissionRequest = {
      requestId: "req-1",
      sessionId: "sess-1",
      agentId: "claude",
      toolName: "bash",
      title: "Run tests",
      command: "bun test",
      paths: ["src/index.ts"],
      description: "Execute unit test suite",
      createdAt: Date.now(),
    };

    const decisions: Array<{ id: string; decision: string }> = [];

    const first = render(
      React.createElement(PermissionPrompt, {
        request,
        onDecision: (id, decision) => decisions.push({ id, decision }),
      }),
    );

    const frame = stripAnsi(first.lastFrame() ?? "");
    expect(frame).toContain("Run tests");
    expect(frame).toContain("bun test");
    expect(frame).toContain("src/index.ts");
    expect(frame).toContain("Allow once");
    expect(frame).toContain("Allow session");
    expect(frame).toContain("Deny");

    first.stdin.write("1");
    await flushUi();
    expect(decisions).toEqual([{ id: "req-1", decision: "allow-once" }]);
    first.unmount();

    const second = render(
      React.createElement(PermissionPrompt, {
        request: { ...request, requestId: "req-2" },
        onDecision: (id, decision) => decisions.push({ id, decision }),
      }),
    );
    second.stdin.write("s");
    await flushUi();
    expect(decisions[1]).toEqual({ id: "req-2", decision: "allow-session" });
    second.unmount();

    const third = render(
      React.createElement(PermissionPrompt, {
        request: { ...request, requestId: "req-3" },
        onDecision: (id, decision) => decisions.push({ id, decision }),
      }),
    );
    third.stdin.write("\u001b[C");
    await flushUi();
    third.stdin.write("\u001b[C");
    await flushUi();
    third.stdin.write("\r");
    await flushUi();
    expect(decisions[2]).toEqual({ id: "req-3", decision: "deny" });
    third.unmount();
  });
});

describe("Composer & ScrollbackItem", () => {
  test("Composer supports multi-line editing with Ctrl+J / Shift+Enter, slash hints, and Enter submit", async () => {
    const submitted: string[] = [];
    const instance = render(
      React.createElement(Composer, {
        isBusy: false,
        onSubmit: (value) => submitted.push(value),
        onCancelTurn: () => {},
        onNextSession: () => {},
        onPrevSession: () => {},
      }),
    );

    instance.stdin.write("/mo");
    await flushUi();
    expect(stripAnsi(instance.lastFrame() ?? "")).toContain("/model");
    expect(stripAnsi(instance.lastFrame() ?? "")).not.toContain("/agent");

    // Clear and test multiline with Ctrl+J (\n) and Shift+Enter (\x1b[13;2u)
    instance.stdin.write("\u0015"); // Ctrl+U clear
    await flushUi();
    instance.stdin.write("line1");
    instance.stdin.write("\n");
    instance.stdin.write("line2");
    instance.stdin.write("\u001b[13;2u");
    instance.stdin.write("line3");
    await flushUi();
    instance.stdin.write("\r");
    await flushUi();

    expect(submitted).toEqual(["line1\nline2\nline3"]);
  });

  test("Composer deletes backward on DEL (\\x7f) and BS (\\x08) and forward on \\x1b[3~", async () => {
    const submitted: string[] = [];
    const instance = render(
      React.createElement(Composer, {
        isBusy: false,
        onSubmit: (value) => submitted.push(value),
        onCancelTurn: () => {},
        onNextSession: () => {},
        onPrevSession: () => {},
      }),
    );

    instance.stdin.write("abcd");
    await flushUi();
    instance.stdin.write("\x7f"); // DEL backward delete -> "abc"
    await flushUi();
    instance.stdin.write("\x08"); // BS backward delete -> "ab"
    await flushUi();
    instance.stdin.write("\u001b[D"); // Left arrow before 'b'
    await flushUi();
    instance.stdin.write("\u001b[3~"); // Forward delete -> removes 'b', leaving "a"
    await flushUi();
    instance.stdin.write("\r");
    await flushUi();

    expect(submitted).toEqual(["a"]);
  });

  test("ScrollbackItem renders assistant tool calls and unified diffs", () => {
    const { lastFrame } = render(
      React.createElement(ScrollbackItem, {
        item: {
          id: "turn-1",
          kind: "turn",
          turn: {
            id: "t1",
            sessionId: "s1",
            role: "assistant",
            agentId: "claude",
            modelId: "opus",
            content: "Updated file.",
            toolCalls: [
              {
                id: "tc-1",
                title: "Edit src/app.ts",
                kind: "edit",
                status: "completed",
                diff: "--- src/app.ts\n+++ src/app.ts\n-const x = 1;\n+const x = 2;",
              },
            ],
            createdAt: Date.now(),
          },
        },
      }),
    );

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("● Edited app.ts +1 -1 ✓");
    expect(frame).not.toContain("+const x = 2;");
    expect(frame).toContain("Updated file.");
  });

  test("ScrollbackItem groups multiple tool calls with fx tree connectors and renders markdown", () => {
    const { lastFrame } = render(
      React.createElement(ScrollbackItem, {
        item: {
          id: "turn-2",
          kind: "turn",
          turn: {
            id: "t2",
            sessionId: "s1",
            role: "assistant",
            agentId: "claude",
            modelId: "opus",
            content:
              "## Summary\n- First **item** with `code`\n> quote line\n| Key | Val |\n|---|---|\n| A | 1 |\n\x1b[31mred\x1b[0m",
            toolCalls: [
              { id: "tc-1", title: "Read src/a.ts", kind: "read", status: "completed" },
              { id: "tc-2", title: "Read src/b.ts", kind: "read", status: "completed" },
            ],
            createdAt: Date.now(),
          },
        },
      }),
    );

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("● Read files ✓");
    expect(frame).toContain("└ Read a.ts, b.ts");
    expect(frame).toContain("Summary");
    expect(frame).toContain("• First item with code");
    expect(frame).toContain("│ quote line");
    expect(frame).toContain("Key │ Val");
    expect(frame).toContain("───┼───");
    expect(frame).toContain("Explored 2 files");
  });

  test("ScrollbackItem condenses 4+ commands into +N more summary", () => {
    const { lastFrame } = render(
      React.createElement(ScrollbackItem, {
        item: {
          id: "turn-3",
          kind: "turn",
          turn: {
            id: "t3",
            sessionId: "s1",
            role: "assistant",
            agentId: "claude",
            modelId: "opus",
            content: "All checked.",
            toolCalls: [
              { id: "c1", title: "pwd", kind: "execute", status: "completed" },
              { id: "c2", title: "printf ok", kind: "execute", status: "completed" },
              { id: "c3", title: "git status", kind: "execute", status: "completed" },
              { id: "c4", title: "ls -la", kind: "execute", status: "completed" },
            ],
            createdAt: Date.now(),
          },
        },
      }),
    );

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("● Ran commands ✓");
    expect(frame).toContain("└ Ran pwd, printf, git status +1 more");
    expect(frame).toContain("Ran 4 commands");
  });

  test("ScrollbackItem builds fx StoryHeader and condenses interleaved reads/commands even with output", () => {
    const { lastFrame } = render(
      React.createElement(ScrollbackItem, {
        item: {
          id: "turn-4",
          kind: "turn",
          turn: {
            id: "t4",
            sessionId: "s1",
            role: "assistant",
            agentId: "claude",
            modelId: "opus",
            content: "Done.",
            toolCalls: [
              { id: "c1", title: "ls -la && git status -sb", kind: "execute", status: "completed", output: "files..." },
              { id: "r1", title: "File src/a.ts", kind: "read", status: "completed", output: "code..." },
              { id: "r2", title: "File src/b.ts", kind: "read", status: "completed", output: "code..." },
              { id: "e1", title: "Edit src/c.ts", kind: "edit", status: "completed", diff: "-a\n+b" },
              { id: "c3", title: "git diff --stat", kind: "execute", status: "completed", output: "stat" },
              { id: "c4", title: "git log -n 3", kind: "execute", status: "completed", output: "log" },
            ],
            createdAt: Date.now(),
          },
        },
      }),
    );

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("● Edited a file, ran commands, read files ✓");
    expect(frame).toContain("├ Edited c.ts +1 -1");
    expect(frame).toContain("├ Read a.ts, b.ts");
    expect(frame).toContain("└ Ran ls, git status, git diff +1 more");
  });

  test("ScrollbackItem resolves bare tool names from locations/input, splits sequential segments, and indents markdown", () => {
    const { lastFrame } = render(
      React.createElement(ScrollbackItem, {
        item: {
          id: "turn-5",
          kind: "turn",
          turn: {
            id: "t5",
            sessionId: "s1",
            role: "assistant",
            agentId: "opencode",
            modelId: "gpt-5",
            content: "First finding.\n\nSecond finding.",
            toolCalls: [
              { id: "r1", title: "read", kind: "read", status: "completed", locations: ["src/alpha.ts"] },
              { id: "r2", title: "read", kind: "read", status: "completed", input: { filePath: "src/beta.ts" } },
              { id: "s1", title: "glob", kind: "search", status: "completed", input: { pattern: "**/*.ts" } },
              { id: "c1", title: "bash", kind: "execute", status: "completed", input: { command: "bun test" } },
            ],
            segments: [
              {
                type: "tools",
                toolCalls: [
                  { id: "r1", title: "read", kind: "read", status: "completed", locations: ["src/alpha.ts"] },
                  { id: "r2", title: "read", kind: "read", status: "completed", input: { filePath: "src/beta.ts" } },
                ],
              },
              { type: "text", text: "First finding." },
              {
                type: "tools",
                toolCalls: [
                  { id: "s1", title: "glob", kind: "search", status: "completed", input: { pattern: "**/*.ts" } },
                  { id: "c1", title: "bash", kind: "execute", status: "completed", input: { command: "bun test" } },
                ],
              },
              { type: "text", text: "Second finding." },
            ],
            createdAt: Date.now(),
          },
        },
      }),
    );

    const frame = stripAnsi(lastFrame() ?? "");
    expect(frame).toContain("● Read files ✓");
    expect(frame).toContain("└ Read alpha.ts, beta.ts");
    expect(frame).toContain("● Ran a command, searched ✓");
    expect(frame).toContain("├ Ran bun test");
    expect(frame).toContain("└ Matched **/*.ts");
    // 2-space left gutter on markdown prose
    expect(frame).toContain("\n  First finding.");
    expect(frame).toContain("\n  Second finding.");
  });

  test("ThoughtTailView streams active tail, ScrollbackItem omits finished thought clutter, and ToolCallView keeps descriptive titles clean", () => {
    const activeThought = stripAnsi(
      render(
        React.createElement(ThoughtTailView, {
          thought: "Step 1: inspect\nStep 2: check types\nStep 3: edit\nStep 4: verify",
          active: true,
          maxLines: 2,
        }),
      ).lastFrame() ?? "",
    );
    expect(activeThought).toContain("· Thinking");
    expect(activeThought).toContain("Step 3: edit");
    expect(activeThought).toContain("Step 4: verify");
    expect(activeThought).not.toContain("Step 1: inspect");

    const finishedTurn = stripAnsi(
      render(
        React.createElement(ScrollbackItem, {
          item: {
            id: "turn-thought",
            kind: "turn",
            turn: {
              id: "tt-1",
              sessionId: "s1",
              role: "assistant",
              agentId: "claude",
              modelId: "opus",
              content: "Done.",
              toolCalls: [],
              segments: [
                { type: "thought", text: "Line A\nLine B" },
                { type: "text", text: "Done." },
              ],
              createdAt: Date.now(),
            },
          },
        }),
      ).lastFrame() ?? "",
    );
    expect(finishedTurn).not.toContain("· Thought");
    expect(finishedTurn).toContain("Done.");

    const mcpTool = stripAnsi(
      render(
        React.createElement(ToolCallView, {
          toolCall: {
            id: "tc-mcp",
            title: "MCP Tool take_screenshot",
            kind: "execute",
            status: "failed",
            output: "terminal:exec-1234-abcd\nTarget closed",
          },
        }),
      ).lastFrame() ?? "",
    );
    expect(mcpTool).toContain("● MCP Tool take_screenshot ✗");
    expect(mcpTool).not.toContain("Exited");
    expect(mcpTool).not.toContain("terminal:exec-1234-abcd");
    expect(mcpTool).toContain("Target closed");
  });
});

describe("App integration", () => {
  test("streams prompt responses to scrollback, switches agent+model via tabbed /model picker, handles permission prompt, and switches sessions", async () => {
    const dir = createTempDir("loom-ui-app");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "worktrees") });

    const repoDir = await initTempGitRepo();
    const initial = await service.createSession({
      title: "Main",
      cwd: repoDir,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    const app = render(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd: repoDir,
        initialSessionId: initial.id,
      }),
    );

    await flushUi(40);
    expect(stripAnsi(app.lastFrame() ?? "")).toContain("agent-a/model-a");

    // 1. Send normal prompt and observe assistant reply in scrollback
    app.stdin.write("hello world\r");
    await waitFor(() => stripAnsi(app.frames.join("\n")).includes("echo:hello world"));

    // 2. Run /model without args -> tabbed picker opens with agent tabs, Right arrow switches to agent-b, Enter selects agent-b/model-b
    app.stdin.write("/model\r");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("Models ") && frame.includes("[agent-a]") && frame.includes("agent-b");
    });
    app.stdin.write("\u001b[C"); // Right arrow -> agent-b tab
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("[agent-b]") && frame.includes("model-b");
    });
    app.stdin.write("\r");
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("agent-b/model-b"));

    // 3. Create isolated worktree session via /new --worktree
    app.stdin.write("/new --worktree fix bugs\r");
    await waitFor(() => service.listSessions().length === 2);
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("wt"));

    // 4. Switch back via Ctrl+P and verify divider + permission prompt round-trip
    app.stdin.write("\u0010"); // Ctrl+P
    await waitFor(() => stripAnsi(app.frames.join("\n")).includes("Main"));

    app.stdin.write("NEED_PERMISSION\r");
    await waitFor(
      () => stripAnsi(app.lastFrame() ?? "").includes("Allow once"),
      4000,
      () => `waiting Allow once, frame:\n${stripAnsi(app.lastFrame() ?? "")}`,
    );
    app.stdin.write("1");
    await waitFor(
      () => stripAnsi(app.frames.join("\n")).includes("Permission granted: allow_once"),
      4000,
      () =>
        `waiting Permission granted, pending=${JSON.stringify(service.getPendingPermissions())}\nlastFrame:\n${stripAnsi(app.lastFrame() ?? "")}\nsessions=${JSON.stringify(service.listSessions().map((s) => [s.title, s.status]))}`,
    );
  });

  test("cancels an active SLOW_TURN via Esc", async () => {
    const dir = createTempDir("loom-ui-cancel");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "worktrees") });

    const initial = await service.createSession({
      title: "Cancel Test",
      cwd: dir,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    const app = render(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd: dir,
        initialSessionId: initial.id,
      }),
    );

    app.stdin.write("SLOW_TURN\r");
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("Working ("));
    app.stdin.write("\u001b"); // Esc
    await waitFor(() => service.getSession(initial.id)?.status === "idle");
  });

  test("handles /mode, /model picker, /diff, /help, and background approval isolation", async () => {
    const dir = createTempDir("loom-ui-features");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "worktrees") });

    const repoDir = await initTempGitRepo();
    const s1 = await service.createSession({
      title: "Foreground",
      cwd: repoDir,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    const s2 = await service.createSession({
      title: "Background",
      cwd: repoDir,
      activeAgentId: "agent-b",
      activeModelId: "model-b",
    });

    const app = render(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd: repoDir,
        initialSessionId: s1.id,
        initialWarnings: ["Resumed with test warning"],
      }),
    );

    await flushUi(30);
    expect(stripAnsi(app.frames.join("\n"))).toContain("Resumed with test warning");

    // /mode auto
    app.stdin.write("/mode auto\r");
    await waitFor(() => service.getSession(s1.id)?.mode === "auto");
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("auto · agent-a/model-a"));

    // /model picker -> move up from model-a to ACP-discovered mock-pro -> Enter
    app.stdin.write("/model\r");
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("Models "));
    app.stdin.write("\u001b[A\r");
    await waitFor(() => service.getSession(s1.id)?.activeModelId === "mock-pro");

    // /help -> opens interactive fx-style Commands panel -> Esc closes
    app.stdin.write("/help\r");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("Commands ") && frame.includes("[All]");
    });
    app.stdin.write("\u001b");
    await waitFor(() => !stripAnsi(app.lastFrame() ?? "").includes("tab/←→ category"));

    // /diff shows modified file in git repo
    writeFileSync(join(repoDir, "README.md"), "# Loom Updated\n");
    app.stdin.write("/diff\r");
    await waitFor(() => stripAnsi(app.frames.join("\n")).includes("+# Loom Updated"));

    // Trigger background permission in s2 while s1 stays active
    let bgError: unknown;
    const bgPromptPromise = service.sendPrompt(s2.id, "NEED_PERMISSION").catch((err) => {
      bgError = err;
    });
    await waitFor(() => service.getSession(s2.id)?.status === "needs-approval");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("! #2") && frame.includes("approval");
    });
    const frameWithBgApproval = stripAnsi(app.lastFrame() ?? "");
    // Focus stays on s1 without rendering s2's PermissionPrompt over s1
    expect(frameWithBgApproval).not.toContain("Approval required");

    // Switch to s2 via /sessions 2 -> now PermissionPrompt appears
    app.stdin.write("/sessions 2\r");
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("Approval required"));
    app.stdin.write("y");
    await bgPromptPromise;
    expect(bgError).toBeUndefined();
    await waitFor(() => service.getSession(s2.id)?.status === "idle");
  });

  test("clears live stream on turn crash/error, guards rapid double-submit, and detaches removed worktrees", async () => {
    const dir = createTempDir("loom-ui-fixes");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "worktrees") });

    const repoDir = await initTempGitRepo();
    const initial = await service.createSession({
      title: "Fix Checks",
      cwd: repoDir,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    const app = render(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd: repoDir,
        initialSessionId: initial.id,
      }),
    );

    await flushUi(30);

    // 1. Rapid double-submit on same tick is blocked by inFlightPromptsRef guard
    app.stdin.write("SLOW_TURN\rsecond prompt\r");
    await waitFor(() => stripAnsi(app.frames.join("\n")).includes("Session is currently running"));
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("Working ("));
    app.stdin.write("\u001b"); // Esc cancels SLOW_TURN
    await waitFor(() => service.getSession(initial.id)?.status === "idle");
    await flushUi(30);
    expect(stripAnsi(app.lastFrame() ?? "")).not.toContain("streaming");

    // 2. Mid-turn crash clears liveStreams so UI never remains stuck showing "streaming"
    app.stdin.write("CRASH_ME\r");
    await waitFor(() => service.getSession(initial.id)?.status === "error");
    await flushUi(40);
    const crashFrame = stripAnsi(app.lastFrame() ?? "");
    expect(crashFrame).not.toContain("streaming");
    expect(crashFrame).toContain("mock agent fatal crash");

    // 3. /worktree remove guards while running and clears persisted worktree state once idle
    app.stdin.write("/new --worktree clean-wt\r");
    await waitFor(() => service.listSessions().length === 2);
    const wtSession = service.listSessions().find((s) => s.title === "clean-wt")!;
    expect(wtSession.worktreePath).not.toBeNull();
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("[wt]"));

    app.stdin.write("SLOW_TURN\r");
    await waitFor(() => service.getSession(wtSession.id)?.status === "running");
    app.stdin.write("/worktree remove\r");
    await waitFor(() =>
      stripAnsi(app.frames.join("\n")).includes("Cannot remove worktree while session is 'running'"),
    );
    expect(service.getSession(wtSession.id)?.worktreePath).not.toBeNull();

    app.stdin.write("\u001b"); // Esc cancels SLOW_TURN
    await waitFor(() => service.getSession(wtSession.id)?.status === "idle");

    app.stdin.write("/worktree remove\r");
    await waitFor(() => service.getSession(wtSession.id)?.worktreePath === null);
    const updatedWt = service.getSession(wtSession.id)!;
    expect(updatedWt.worktreeBranch).toBeNull();
    await flushUi(40);
    const stripLine = stripAnsi(app.lastFrame() ?? "")
      .split("\n")
      .find((line) => line.includes("#2"));
    expect(stripLine).toBeDefined();
    expect(stripLine).not.toContain("[wt]");

    app.stdin.write("/worktree status\r");
    await waitFor(() => stripAnsi(app.frames.join("\n")).includes("Session runs directly in"));
  });

  test("windows long /model lists with scroll indicators and keeps footer visible", async () => {
    const dir = createTempDir("loom-ui-model-scroll");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "worktrees") });

    const manyModels = Array.from({ length: 30 }, (_, idx) => ({
      id: `model-${String(idx).padStart(2, "0")}`,
      name: `Model ${idx}`,
    }));
    db.setAgentModels("agent-a", manyModels);
    service.getAvailableModels = async () => manyModels;

    const initial = await service.createSession({
      title: "Scroll Test",
      cwd: dir,
      activeAgentId: "agent-a",
      activeModelId: "model-00",
    });

    const app = render(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd: dir,
        initialSessionId: initial.id,
      }),
    );

    await flushUi(40);
    app.stdin.write("/model\r");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("Models 30") && /↓ \d+ more/.test(frame);
    });

    const topFrame = stripAnsi(app.lastFrame() ?? "");
    expect(topFrame).toContain("model-00");
    expect(topFrame).not.toContain("model-29");
    expect(topFrame).toContain("tab/←→ agent");

    // Pressing Up wraps to the last item (model-29) and slides the window to the bottom
    app.stdin.write("\u001b[A");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return /↑ \d+ more/.test(frame) && frame.includes("model-29");
    });
    expect(stripAnsi(app.lastFrame() ?? "")).not.toContain("model-00");
  });

  test("auto-titles sessions, opens tabbed /resume picker, and supports inline rename (r) and delete (d) plus /rename", async () => {
    const dir = createTempDir("loom-ui-session-mgr");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "worktrees") });

    const s1 = await service.createSession({
      title: "Main Session",
      cwd: dir,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    const s2 = await service.createSession({
      title: "Other Repo Task",
      cwd: "/tmp/other-repo-path",
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    const app = render(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd: dir,
        initialSessionId: s1.id,
      }),
    );

    await flushUi(40);
    // Sending first prompt auto-titles s1
    app.stdin.write("Investigate memory leak\r");
    await waitFor(() => service.getSession(s1.id)?.title === "Investigate memory leak");

    // /rename <title> renames active session directly
    app.stdin.write("/rename Memory Leak Fix\r");
    await waitFor(() => service.getSession(s1.id)?.title === "Memory Leak Fix");

    // /resume opens tabbed Sessions picker (`[This Repo]` vs `All`)
    app.stdin.write("/resume\r");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("Sessions 1") && frame.includes("[This Repo]") && frame.includes("All");
    });

    // Switch tab to All -> shows both s1 and s2
    app.stdin.write("\t");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("Sessions 2") && frame.includes("Other Repo Task");
    });

    // Rename highlighted row inline with `r`
    app.stdin.write("r");
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("Rename:"));
    app.stdin.write(" v2");
    await flushUi();
    app.stdin.write("\r");
    await waitFor(
      () =>
        service.getSession(s1.id)?.title === "Memory Leak Fix v2" ||
        service.getSession(s2.id)?.title === "Other Repo Task v2",
    );

    // Move to s2 and delete it with `d` then `y`
    app.stdin.write("\u001b[B");
    await flushUi();
    app.stdin.write("d");
    await waitFor(() => stripAnsi(app.lastFrame() ?? "").includes("? (y/n)"));
    app.stdin.write("y");
    await waitFor(() => service.listSessions().length === 1);

    // Close the /resume picker with Esc, then /clear <name> labels s1 and starts a fresh session
    app.stdin.write("\u001b");
    await waitFor(() => !stripAnsi(app.lastFrame() ?? "").includes("tab/←→ scope"));
    app.stdin.write("/clear Saved Memory Session\r");
    await waitFor(() => service.listSessions().length === 2);
    expect(service.getSession(s1.id)?.title).toBe("Saved Memory Session");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("loomx v0.1.0") && !frame.includes("Investigate memory leak");
    });
  });

  test("dismisses PermissionPrompt and unlocks composer on Esc cancel or agent crash while approval is open", async () => {
    const dir = createTempDir("loom-ui-perm-cancel");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "worktrees") });

    const initial = await service.createSession({
      title: "Permission Cancel Test",
      cwd: dir,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    const app = render(
      React.createElement(App, {
        service,
        registry,
        worktreeManager,
        cwd: dir,
        initialSessionId: initial.id,
      }),
    );

    await flushUi(30);

    // 1. Open PermissionPrompt via NEED_PERMISSION, then press Esc to cancel
    app.stdin.write("NEED_PERMISSION\r");
    await waitFor(
      () => stripAnsi(app.lastFrame() ?? "").includes("Approval required"),
      4000,
      () => `waiting PermissionPrompt, frame:\n${stripAnsi(app.lastFrame() ?? "")}`,
    );
    expect(service.getSession(initial.id)?.status).toBe("needs-approval");

    app.stdin.write("\u001b"); // Esc
    await waitFor(() => service.getSession(initial.id)?.status === "idle");
    await waitFor(() => !stripAnsi(app.lastFrame() ?? "").includes("Approval required"));
    expect(service.getPendingPermissions(initial.id)).toEqual([]);

    // Composer must be unlocked and accept subsequent prompts
    app.stdin.write("after esc cancel\r");
    await waitFor(() => stripAnsi(app.frames.join("\n")).includes("echo:after esc cancel"));

    // 2. Agent crashes while PermissionPrompt is open -> PermissionPrompt clears and composer unlocks
    app.stdin.write("NEED_PERMISSION_CRASH\r");
    await waitFor(
      () => stripAnsi(app.lastFrame() ?? "").includes("Approval required"),
      4000,
      () => `waiting PermissionPrompt before crash, frame:\n${stripAnsi(app.lastFrame() ?? "")}`,
    );

    await waitFor(() => service.getSession(initial.id)?.status === "error");
    await waitFor(() => !stripAnsi(app.lastFrame() ?? "").includes("Approval required"));
    expect(service.getPendingPermissions(initial.id)).toEqual([]);

    app.stdin.write("/help\r");
    await waitFor(() => {
      const frame = stripAnsi(app.lastFrame() ?? "");
      return frame.includes("Commands ") && frame.includes("[All]");
    });
  });
});

describe("CLI helpers", () => {
  test("parseCliArgs parses loom, --resume [id], and doctor", () => {
    expect(parseCliArgs([])).toEqual({ command: "run", resume: false });
    expect(parseCliArgs(["--resume"])).toEqual({ command: "run", resume: true });
    expect(parseCliArgs(["--resume", "sess-42"])).toEqual({
      command: "run",
      resume: true,
      resumeId: "sess-42",
    });
    expect(parseCliArgs(["-c"])).toEqual({
      command: "run",
      resume: true,
      continueLatest: true,
    });
    expect(parseCliArgs(["doctor"])).toEqual({ command: "doctor" });
  });

  test("runDoctor reports agent availability and install hints", async () => {
    const dir = createTempDir("loom-doctor");
    const registry = await createTestRegistry();
    const worktreeManager = new WorktreeManager({ defaultBaseDir: join(dir, "wt") });
    const lines: string[] = [];

    const code = await runDoctor({
      registry,
      worktreeManager,
      cwd: dir,
      dbPath: join(dir, "loom.db"),
      write: (text) => lines.push(text),
    });

    const output = lines.join("");
    expect(code).toBe(0);
    expect(output).toContain("agent-a");
    expect(output).toContain("codex");
    expect(output).toContain("Install Codex CLI");
  });

  test("runCli shuts down ProcessManager child processes and closes SessionDb on exit", async () => {
    const dir = createTempDir("loom-cli-cleanup");
    const dbPath = join(dir, "loom.db");
    const registry = await createTestRegistry();

    const seedDb = new SessionDb(dbPath);
    seedDb.createSession(
      createInitialSession({
        id: "sess-cli-cleanup",
        title: "CLI Cleanup",
        cwd: dir,
        activeAgentId: "agent-a",
        activeModelId: "model-a",
      }),
    );
    seedDb.close();

    const acquiredConnections: AcpConnection[] = [];
    const origAcquire = ProcessManager.prototype.acquire;
    const acquireSpy = spyOn(ProcessManager.prototype, "acquire").mockImplementation(async function (
      this: ProcessManager,
      ...args
    ) {
      const conn = await origAcquire.apply(this, args);
      acquiredConnections.push(conn);
      return conn;
    });
    const serviceShutdownSpy = spyOn(SessionService.prototype, "shutdown");
    const pmShutdownSpy = spyOn(ProcessManager.prototype, "shutdownAll");
    const dbCloseSpy = spyOn(SessionDb.prototype, "close");

    try {
      const code = await runCli(["--resume", "sess-cli-cleanup"], {
        cwd: dir,
        dbPath,
        registry,
        renderFn: () => ({
          waitUntilExit: async () => {},
          unmount: () => {},
        }),
      });

      expect(code).toBe(0);
      expect(acquiredConnections).toHaveLength(1);
      expect(acquiredConnections[0]?.isClosed).toBe(true);
      expect(serviceShutdownSpy).toHaveBeenCalledTimes(1);
      expect(pmShutdownSpy).toHaveBeenCalledTimes(1);
      expect(dbCloseSpy).toHaveBeenCalledTimes(1);

      // Early error return path also shuts down and closes DB cleanly
      const errCode = await runCli(["--resume", "nonexistent-session-id"], {
        cwd: dir,
        dbPath,
        registry,
      });
      expect(errCode).toBe(1);
      expect(serviceShutdownSpy).toHaveBeenCalledTimes(2);
      expect(pmShutdownSpy).toHaveBeenCalledTimes(2);
      expect(dbCloseSpy).toHaveBeenCalledTimes(2);
    } finally {
      acquireSpy.mockRestore();
      serviceShutdownSpy.mockRestore();
      pmShutdownSpy.mockRestore();
      dbCloseSpy.mockRestore();
    }
  });
});

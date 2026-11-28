import * as acp from "@agentclientprotocol/sdk";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { AcpConnection, UnsupportedCapabilityError } from "../../src/acp/client";
import { ProcessManager } from "../../src/acp/manager";
import { AgentRegistry } from "../../src/agents/registry";
import { SessionDb } from "../../src/sessions/db";
import { buildHandoffPrompt } from "../../src/sessions/handoff";
import { SessionService, type SessionChangeEvent } from "../../src/sessions/service";
import type { Turn } from "../../src/types";

const MOCK_AGENT_PATH = resolve(import.meta.dir, "../fixtures/mock-acp-agent.ts");
const TEST_CWD = resolve(import.meta.dir, "../..");

const tempDirs: string[] = [];
const servicesToCleanup: SessionService[] = [];
const dbsToCleanup: SessionDb[] = [];
const managersToCleanup: ProcessManager[] = [];
const spiesToRestore: Array<{ mockRestore: () => void }> = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), `${prefix}-`));
  tempDirs.push(dir);
  return dir;
}

async function createTestRegistry(): Promise<AgentRegistry> {
  const bunBin = Bun.which("bun") ?? process.execPath;
  const envBin = Bun.which("env") ?? "/usr/bin/env";
  const registry = new AgentRegistry({
    configPath: "/nonexistent/loom-test-agents.json",
    whichFn: (bin) => {
      if (bin === "bun") return bunBin;
      if (bin === "env") return envBin;
      return null;
    },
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
        id: "agent-crash",
        name: "Crashing Agent",
        command: ["env", "CRASH_ON_PROMPT=1", bunBin, "run", MOCK_AGENT_PATH],
        models: ["model-crash"],
        defaultModel: "model-crash",
      },
    ],
  });
  await registry.load();
  return registry;
}

afterEach(async () => {
  while (spiesToRestore.length > 0) {
    spiesToRestore.pop()?.mockRestore();
  }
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

describe("SessionService, SessionDb & Context Handoff", () => {
  test("creates a session persisted in SQLite, sends prompts to ACP agent, and records user + assistant turns", async () => {
    const dir = createTempDir("loom-session-create");
    const dbPath = join(dir, "loom.db");
    const db = new SessionDb(dbPath);
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const events: SessionChangeEvent[] = [];
    const unsub = service.onChange((event) => events.push(event));

    const session = await service.createSession({
      id: "sess-1",
      title: "Fix auth",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    expect(session.id).toBe("sess-1");
    expect(session.status).toBe("idle");
    expect(session.cwd).toBe(TEST_CWD);
    expect(session.worktreePath).toBeNull();

    const listed = service.listSessions();
    expect(listed).toHaveLength(1);
    expect(listed[0]?.id).toBe("sess-1");

    const reply1 = await service.sendPrompt(session.id, "hello world");
    expect(reply1.role).toBe("assistant");
    expect(reply1.agentId).toBe("agent-a");
    expect(reply1.modelId).toBe("model-a");
    expect(reply1.content).toBe("Hello echo:hello world");

    const reply2 = await service.sendPrompt(session.id, "WITH_TOOL");
    expect(reply2.content).toBe("Tool finished.");
    expect(reply2.toolCalls).toHaveLength(1);
    expect(reply2.toolCalls[0]?.id).toBe("tc-edit-1");
    expect(reply2.toolCalls[0]?.status).toBe("completed");
    expect(reply2.toolCalls[0]?.locations).toEqual(["/tmp/app.ts"]);
    expect(reply2.toolCalls[0]?.diff).toContain("+const a = 2;");

    const turns = service.getTurns(session.id);
    expect(turns).toHaveLength(4);
    expect(turns.map((t) => [t.role, t.content])).toEqual([
      ["user", "hello world"],
      ["assistant", "Hello echo:hello world"],
      ["user", "WITH_TOOL"],
      ["assistant", "Tool finished."],
    ]);

    // Verify persistence from a fresh SessionDb reader on the same SQLite file
    const readerDb = new SessionDb(dbPath);
    dbsToCleanup.push(readerDb);
    const persistedSession = readerDb.getSession("sess-1");
    expect(persistedSession?.agentBindings["agent-a"]).toBeTruthy();
    expect(persistedSession?.status).toBe("idle");
    expect(readerDb.getTurns("sess-1")).toHaveLength(4);

    unsub();
    expect(events.some((e) => e.type === "session_created")).toBe(true);
    expect(events.some((e) => e.type === "turn_added")).toBe(true);
    expect(events.some((e) => e.type === "stream" && e.event.type === "text_delta")).toBe(true);
  });

  test("switches agent mid-session with handoff for new agent and loadSession + delta when switching back", async () => {
    const dir = createTempDir("loom-session-switch");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const newSpy = spyOn(AcpConnection.prototype, "newSession");
    const loadSpy = spyOn(AcpConnection.prototype, "loadSession");
    spiesToRestore.push(newSpy, loadSpy);

    const session = await service.createSession({
      id: "sess-switch",
      title: "Multi-agent feature",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    await service.sendPrompt(session.id, "Implement login flow");
    expect(newSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledTimes(0);

    // Switch to agent-b (new to this session)
    const switchedToB = await service.switchAgent(session.id, "agent-b", "model-b");
    expect(switchedToB.activeAgentId).toBe("agent-b");
    expect(switchedToB.activeModelId).toBe("model-b");

    const replyB = await service.sendPrompt(session.id, "Add logout button");
    expect(newSpy).toHaveBeenCalledTimes(2);
    expect(loadSpy).toHaveBeenCalledTimes(0);
    expect(replyB.agentId).toBe("agent-b");
    expect(replyB.modelId).toBe("model-b");
    expect(replyB.content).toContain("<loom_handoff>");
    expect(replyB.content).toContain("Implement login flow");
    expect(replyB.content).toContain("Add logout button");

    // Stored user turn remains clean without handoff preamble
    const turnsBeforeSwitchBack = service.getTurns(session.id);
    expect(turnsBeforeSwitchBack[2]?.role).toBe("user");
    expect(turnsBeforeSwitchBack[2]?.content).toBe("Add logout button");

    // Switch back to agent-a (already has a native binding)
    const switchedBackToA = await service.switchAgent(session.id, "agent-a", "model-a");
    expect(switchedBackToA.activeAgentId).toBe("agent-a");

    const nativeA = db.getAgentBinding(session.id, "agent-a");
    expect(nativeA).toBeTruthy();

    const replyA2 = await service.sendPrompt(session.id, "Review changes");
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledWith(nativeA!, TEST_CWD);
    expect(newSpy).toHaveBeenCalledTimes(2);
    expect(replyA2.content).toContain("<loom_handoff>");
    expect(replyA2.content).toContain("Add logout button");
    expect(replyA2.content).not.toContain("Implement login flow");
    expect(replyA2.content).toContain("Review changes");
  });

  test("live resumes across fresh SessionService via loadSession, falls back to newSession + handoff when unsupported, and falls back to cwd with warning when worktreePath is missing", async () => {
    const dir = createTempDir("loom-session-resume");
    const dbPath = join(dir, "loom.db");
    const registry = await createTestRegistry();

    // Part 1: Create session and run turns in first SessionService instance
    const db1 = new SessionDb(dbPath);
    dbsToCleanup.push(db1);
    const pm1 = new ProcessManager();
    managersToCleanup.push(pm1);
    const svc1 = new SessionService({ db: db1, registry, processManager: pm1 });
    servicesToCleanup.push(svc1);

    const session = await svc1.createSession({
      id: "sess-resume",
      title: "Resume me",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    await svc1.setMode(session.id, "plan");
    await svc1.setModel(session.id, "mock-pro");
    await svc1.sendPrompt(session.id, "Build parser");
    const originalNativeId = db1.getAgentBinding(session.id, "agent-a");
    expect(originalNativeId).toBeTruthy();

    await svc1.shutdown();
    db1.close();

    // Part 2: Resume in fresh SessionService with loadSession supported
    const loadSpy = spyOn(AcpConnection.prototype, "loadSession");
    const newSpy = spyOn(AcpConnection.prototype, "newSession");
    spiesToRestore.push(loadSpy, newSpy);

    const db2 = new SessionDb(dbPath);
    dbsToCleanup.push(db2);
    const pm2 = new ProcessManager();
    managersToCleanup.push(pm2);
    const svc2 = new SessionService({ db: db2, registry, processManager: pm2 });
    servicesToCleanup.push(svc2);

    const resumedSupported = await svc2.resumeSession(session.id);
    expect(resumedSupported.resumedVia).toBe("load");
    expect(resumedSupported.warnings).toEqual([]);
    expect(loadSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledWith(originalNativeId!, TEST_CWD);
    expect(newSpy).toHaveBeenCalledTimes(0);

    const stateReply = await svc2.sendPrompt(session.id, "STATE_CHECK");
    expect(stateReply.content).toBe("mode=plan;model=mock-pro");

    await svc2.shutdown();
    db2.close();
    loadSpy.mockRestore();
    newSpy.mockRestore();

    // Part 3: Resume in fresh SessionService when loadSession is unsupported (MOCK_LOAD_SESSION=0)
    const db3Prep = new SessionDb(dbPath);
    dbsToCleanup.push(db3Prep);
    const pm3Prep = new ProcessManager();
    managersToCleanup.push(pm3Prep);
    const svc3Prep = new SessionService({ db: db3Prep, registry, processManager: pm3Prep });
    servicesToCleanup.push(svc3Prep);

    const noLoadSession = await svc3Prep.createSession({
      id: "sess-resume-noload",
      title: "Resume fallback",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    await svc3Prep.sendPrompt(noLoadSession.id, "Design schema");
    await svc3Prep.shutdown();
    db3Prep.close();

    const fallbackNewSpy = spyOn(AcpConnection.prototype, "newSession");
    const fallbackLoadSpy = spyOn(AcpConnection.prototype, "loadSession");
    spiesToRestore.push(fallbackNewSpy, fallbackLoadSpy);

    const db3 = new SessionDb(dbPath);
    dbsToCleanup.push(db3);
    const pm3 = new ProcessManager({ env: { MOCK_LOAD_SESSION: "0" } });
    managersToCleanup.push(pm3);
    const svc3 = new SessionService({ db: db3, registry, processManager: pm3 });
    servicesToCleanup.push(svc3);

    const resumedFallback = await svc3.resumeSession(noLoadSession.id);
    expect(resumedFallback.resumedVia).toBe("handoff");
    expect(resumedFallback.session.agentBindings["agent-a"]).toBeTruthy();
    expect(fallbackNewSpy).toHaveBeenCalledTimes(1);
    expect(fallbackLoadSpy).toHaveBeenCalledTimes(0);

    const continuedReply = await svc3.sendPrompt(noLoadSession.id, "Implement schema");
    expect(continuedReply.content).toContain("<loom_handoff>");
    expect(continuedReply.content).toContain("Design schema");
    expect(continuedReply.content).toContain("Implement schema");

    fallbackNewSpy.mockRestore();
    fallbackLoadSpy.mockRestore();

    await svc3.shutdown();
    db3.close();

    // Part 4: Missing worktreePath on disk warns and falls back to cwd
    const worktreeDir = createTempDir("loom-deleted-worktree");
    const db4 = new SessionDb(dbPath);
    dbsToCleanup.push(db4);
    const pm4 = new ProcessManager();
    managersToCleanup.push(pm4);
    const svc4 = new SessionService({ db: db4, registry, processManager: pm4 });
    servicesToCleanup.push(svc4);

    const wtSession = await svc4.createSession({
      id: "sess-wt",
      title: "Worktree task",
      cwd: TEST_CWD,
      worktreePath: worktreeDir,
      worktreeBranch: "loom/sess-wt",
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    await svc4.sendPrompt(wtSession.id, "Worktree turn");
    await svc4.shutdown();
    db4.close();

    rmSync(worktreeDir, { recursive: true, force: true });

    const db5 = new SessionDb(dbPath);
    dbsToCleanup.push(db5);
    const pm5 = new ProcessManager();
    managersToCleanup.push(pm5);
    const svc5 = new SessionService({ db: db5, registry, processManager: pm5 });
    servicesToCleanup.push(svc5);

    const warningEvents: string[] = [];
    svc5.onChange((event) => {
      if (event.type === "warning" && event.sessionId === wtSession.id) {
        warningEvents.push(event.message);
      }
    });

    const resumedWt = await svc5.resumeSession(wtSession.id);
    expect(resumedWt.warnings).toHaveLength(1);
    expect(resumedWt.warnings[0]).toContain(worktreeDir);
    expect(resumedWt.warnings[0]).toContain(TEST_CWD);
    expect(warningEvents).toHaveLength(1);
    expect(resumedWt.session.worktreePath).toBeNull();

    const afterFallback = await svc5.sendPrompt(wtSession.id, "After worktree removal");
    expect(afterFallback.content).toBe("Hello echo:After worktree removal");
  });

  test("queues background session permission request with status needs-approval without affecting active session", async () => {
    const dir = createTempDir("loom-session-bg-perm");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const activeSession = await service.createSession({
      id: "sess-active",
      title: "Active work",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    const bgSession = await service.createSession({
      id: "sess-bg",
      title: "Background work",
      cwd: TEST_CWD,
      activeAgentId: "agent-b",
      activeModelId: "model-b",
    });

    let resolvePermQueued!: () => void;
    const permQueued = new Promise<void>((resolve) => {
      resolvePermQueued = resolve;
    });

    service.onChange((event) => {
      if (event.type === "permission_requested" && event.sessionId === bgSession.id) {
        resolvePermQueued();
      }
    });

    const bgPromptPromise = service.sendPrompt(bgSession.id, "NEED_PERMISSION");
    await permQueued;

    const sessions = service.listSessions();
    const bgState = sessions.find((s) => s.id === bgSession.id);
    const activeState = sessions.find((s) => s.id === activeSession.id);
    expect(bgState?.status).toBe("needs-approval");
    expect(activeState?.status).toBe("idle");

    expect(service.getPendingPermissions(activeSession.id)).toEqual([]);
    const bgPending = service.getPendingPermissions(bgSession.id);
    expect(bgPending).toHaveLength(1);
    expect(bgPending[0]?.toolName).toBe("bash");
    expect(bgPending[0]?.command).toBe("echo hello");
    expect(service.getPendingPermissions()).toHaveLength(1);

    // Active session keeps working cleanly while background session waits for approval
    const activeReply = await service.sendPrompt(activeSession.id, "still responsive");
    expect(activeReply.content).toBe("Hello echo:still responsive");
    expect(service.listSessions().find((s) => s.id === bgSession.id)?.status).toBe("needs-approval");

    // Resolve background permission
    await service.resolvePermission(bgPending[0]!.requestId, "allow-once");
    const bgReply = await bgPromptPromise;

    expect(bgReply.content).toContain("Permission granted: allow_once");
    expect(service.getPendingPermissions()).toEqual([]);
    expect(service.listSessions().find((s) => s.id === bgSession.id)?.status).toBe("idle");

    // Verify deny permission also works cleanly without auto-bypassing
    const denyQueued = new Promise<string>((resolve) => {
      const unsub = service.onChange((event) => {
        if (event.type === "permission_requested" && event.sessionId === bgSession.id) {
          unsub();
          resolve(event.request.requestId);
        }
      });
    });
    const bgDenyPromise = service.sendPrompt(bgSession.id, "NEED_PERMISSION");
    const denyReqId = await denyQueued;
    await service.resolvePermission(denyReqId, "deny");
    const bgDenyReply = await bgDenyPromise;
    expect(bgDenyReply.content).toContain("Permission denied");
    expect(service.listSessions().find((s) => s.id === bgSession.id)?.status).toBe("idle");
  });

  test("transitions crashed mid-turn session to error and allows retry or agent switch", async () => {
    const dir = createTempDir("loom-session-crash");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const session = await service.createSession({
      id: "sess-crash",
      title: "Crash recovery",
      cwd: TEST_CWD,
      activeAgentId: "agent-crash",
      activeModelId: "model-crash",
    });

    await expect(service.sendPrompt(session.id, "trigger crash")).rejects.toThrow(
      /mock agent fatal crash/,
    );

    const errored = service.listSessions().find((s) => s.id === session.id);
    expect(errored?.status).toBe("error");
    expect(errored?.errorMessage).toContain("mock agent fatal crash");

    // User can switch agents after an error and continue cleanly with handoff context
    await service.switchAgent(session.id, "agent-b", "model-b");
    const recovered = await service.sendPrompt(session.id, "recover on agent-b");
    expect(recovered.content).toContain("trigger crash");
    expect(recovered.content).toContain("recover on agent-b");
    expect(service.listSessions().find((s) => s.id === session.id)?.status).toBe("idle");
  });

  test("buildHandoffPrompt caps at last 10 turns, includes modified file paths, and computes delta on resume", () => {
    const turns: Turn[] = [];
    for (let i = 1; i <= 12; i++) {
      turns.push({
        id: `t-${i}`,
        sessionId: "s-1",
        role: i % 2 === 1 ? "user" : "assistant",
        agentId: i <= 8 ? "agent-a" : "agent-b",
        modelId: "m-1",
        content: `Turn message ${i}`,
        toolCalls:
          i === 10
            ? [
                {
                  id: "tc-1",
                  title: "Edit file",
                  kind: "edit",
                  status: "completed",
                  locations: ["src/auth.ts"],
                  diff: "--- a/src/auth.ts\n+++ b/src/auth.ts\n-old\n+new",
                },
              ]
            : [],
        createdAt: i * 1000,
      });
    }

    const fullHandoff = buildHandoffPrompt(turns, "agent-c", false);
    expect(fullHandoff).toContain("<loom_handoff>");
    expect(fullHandoff).toContain("</loom_handoff>");
    expect(fullHandoff).toContain("src/auth.ts");
    expect(fullHandoff).toContain("Turn message 3");
    expect(fullHandoff).toContain("Turn message 12");
    expect(fullHandoff).not.toContain("Turn message 2");

    const deltaForA = buildHandoffPrompt(turns, "agent-a", true);
    expect(deltaForA).toContain("<loom_handoff>");
    expect(deltaForA).toContain("Turn message 9");
    expect(deltaForA).toContain("Turn message 12");
    expect(deltaForA).not.toContain("Turn message 8");
    expect(deltaForA).toContain("src/auth.ts");

    const deltaForB = buildHandoffPrompt(turns, "agent-b", true);
    expect(deltaForB).toBe("");

    // An unanswered user turn for targetAgentId does not erase prior delta context on retry
    const turnsWithUnansweredUser: Turn[] = [
      ...turns,
      {
        id: "t-13",
        sessionId: "s-1",
        role: "user",
        agentId: "agent-a",
        modelId: "m-1",
        content: "Crashed retry prompt",
        toolCalls: [],
        createdAt: 13000,
      },
    ];
    const deltaAfterCrash = buildHandoffPrompt(turnsWithUnansweredUser, "agent-a", true);
    expect(deltaAfterCrash).toContain("Turn message 9");
    expect(deltaAfterCrash).toContain("Turn message 12");
    expect(deltaAfterCrash).toContain("Crashed retry prompt");

    expect(buildHandoffPrompt([], "agent-a", false)).toBe("");
  });

  test("normalizes orphaned running and needs-approval statuses on SessionService startup", async () => {
    const dir = createTempDir("loom-session-orphan-reset");
    const dbPath = join(dir, "loom.db");
    const registry = await createTestRegistry();

    const db1 = new SessionDb(dbPath);
    dbsToCleanup.push(db1);
    const pm1 = new ProcessManager();
    managersToCleanup.push(pm1);
    const svc1 = new SessionService({ db: db1, registry, processManager: pm1 });
    servicesToCleanup.push(svc1);

    const runningSess = await svc1.createSession({
      id: "sess-orphan-run",
      title: "Orphan running",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    const approvalSess = await svc1.createSession({
      id: "sess-orphan-perm",
      title: "Orphan approval",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    const errorSess = await svc1.createSession({
      id: "sess-kept-error",
      title: "Kept error",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    db1.updateSession(runningSess.id, { status: "running" });
    db1.updateSession(approvalSess.id, { status: "needs-approval" });
    db1.updateSession(errorSess.id, { status: "error", errorMessage: "previous crash" });

    await svc1.shutdown();
    db1.close();

    const db2 = new SessionDb(dbPath);
    dbsToCleanup.push(db2);
    const pm2 = new ProcessManager();
    managersToCleanup.push(pm2);
    const svc2 = new SessionService({ db: db2, registry, processManager: pm2 });
    servicesToCleanup.push(svc2);

    expect(svc2.getSession(runningSess.id)?.status).toBe("idle");
    expect(svc2.getSession(approvalSess.id)?.status).toBe("idle");
    expect(svc2.getSession(errorSess.id)?.status).toBe("error");
    expect(svc2.getPendingPermissions()).toEqual([]);

    const reply1 = await svc2.sendPrompt(runningSess.id, "recovered after restart");
    expect(reply1.content).toBe("Hello echo:recovered after restart");
    const reply2 = await svc2.sendPrompt(approvalSess.id, "also recovered");
    expect(reply2.content).toBe("Hello echo:also recovered");
  });

  test("preserves delta handoff when prompt fails right after switching back to a prior agent", async () => {
    const dir = createTempDir("loom-session-delta-retry");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const session = await service.createSession({
      id: "sess-delta-retry",
      title: "Switch back crash retry",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    await service.sendPrompt(session.id, "Initial A work");
    await service.switchAgent(session.id, "agent-b", "model-b");
    await service.sendPrompt(session.id, "Work from B");
    await service.switchAgent(session.id, "agent-a", "model-a");

    const promptSpy = spyOn(AcpConnection.prototype, "prompt").mockRejectedValueOnce(
      new Error("transient mid-turn failure"),
    );
    spiesToRestore.push(promptSpy);

    await expect(service.sendPrompt(session.id, "Attempt back on A")).rejects.toThrow(
      /transient mid-turn failure/,
    );
    expect(service.getSession(session.id)?.status).toBe("error");

    promptSpy.mockRestore();

    const retried = await service.sendPrompt(session.id, "Retry back on A");
    expect(retried.content).toContain("<loom_handoff>");
    expect(retried.content).toContain("Work from B");
    expect(retried.content).toContain("Attempt back on A");
    expect(retried.content).toContain("Retry back on A");
    expect(retried.content).not.toContain("Initial A work");
    expect(service.getSession(session.id)?.status).toBe("idle");
  });

  test("guards setModel/setMode against DB-before-RPC mutation and handles UnsupportedCapabilityError cleanly", async () => {
    const dir = createTempDir("loom-session-setter-guards");
    const dbPath = join(dir, "loom.db");
    const db = new SessionDb(dbPath);
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const session = await service.createSession({
      id: "sess-setters",
      title: "Setter guards",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    await service.sendPrompt(session.id, "warm up");

    const updates: SessionChangeEvent[] = [];
    const unsub = service.onChange((event) => {
      if (event.type === "session_updated" && event.session.id === session.id) {
        updates.push(event);
      }
    });

    // Non-capability RPC errors abort before mutating SQLite or emitting session_updated
    const setModelSpy = spyOn(AcpConnection.prototype, "setModel").mockRejectedValueOnce(
      acp.RequestError.invalidParams({ reason: "unknown model" }),
    );
    const setModeSpy = spyOn(AcpConnection.prototype, "setMode").mockRejectedValueOnce(
      acp.RequestError.invalidParams({ reason: "unknown mode" }),
    );
    spiesToRestore.push(setModelSpy, setModeSpy);

    await expect(service.setModel(session.id, "bad-model")).rejects.toThrow();
    await expect(service.setMode(session.id, "plan")).rejects.toThrow();
    expect(service.getSession(session.id)?.activeModelId).toBe("model-a");
    expect(service.getSession(session.id)?.mode).toBe("ask");
    expect(updates).toHaveLength(0);

    setModelSpy.mockRestore();
    setModeSpy.mockRestore();

    // UnsupportedCapabilityError is swallowed cleanly both in direct setters and syncModeAndModel on resume
    const unsupportedModelSpy = spyOn(AcpConnection.prototype, "setModel").mockRejectedValue(
      new UnsupportedCapabilityError("setModel"),
    );
    const unsupportedModeSpy = spyOn(AcpConnection.prototype, "setMode").mockRejectedValue(
      new UnsupportedCapabilityError("setMode"),
    );
    spiesToRestore.push(unsupportedModelSpy, unsupportedModeSpy);

    const updatedModel = await service.setModel(session.id, "mock-pro");
    const updatedMode = await service.setMode(session.id, "plan");
    expect(updatedModel.activeModelId).toBe("mock-pro");
    expect(updatedMode.mode).toBe("plan");
    expect(updates).toHaveLength(2);
    unsub();

    await service.shutdown();
    db.close();

    const db2 = new SessionDb(dbPath);
    dbsToCleanup.push(db2);
    const pm2 = new ProcessManager();
    managersToCleanup.push(pm2);
    const svc2 = new SessionService({ db: db2, registry, processManager: pm2 });
    servicesToCleanup.push(svc2);

    const resumed = await svc2.resumeSession(session.id);
    expect(resumed.resumedVia).toBe("load");
    expect(resumed.session.activeModelId).toBe("mock-pro");
    expect(resumed.session.mode).toBe("plan");

    unsupportedModelSpy.mockRestore();
    unsupportedModeSpy.mockRestore();
  });

  test("skips unsupported mode/model sync and treats -32602 during startup syncModeAndModel as non-fatal warning while keeping explicit setters strict", async () => {
    const dir = createTempDir("loom-session-sync-guard");
    const dbPath = join(dir, "loom.db");
    const db = new SessionDb(dbPath);
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    // 1. Agent returns modes/configOptions that do not advertise session's mode/model -> skips setMode/setModel
    const newSessionNoSupport = spyOn(AcpConnection.prototype, "newSession").mockResolvedValueOnce({
      sessionId: "native-no-support",
      modes: {
        currentModeId: "default",
        availableModes: [{ id: "default", name: "Default" }],
      },
      configOptions: [
        {
          id: "model",
          name: "Model",
          category: "model",
          type: "select",
          currentValue: "other-model",
          options: [{ value: "other-model", name: "Other Model" }],
        },
      ],
    });
    const setModeSpy = spyOn(AcpConnection.prototype, "setMode");
    const setModelSpy = spyOn(AcpConnection.prototype, "setModel");
    const promptSpy = spyOn(AcpConnection.prototype, "prompt").mockResolvedValue({
      stopReason: "end_turn",
    });
    spiesToRestore.push(newSessionNoSupport, setModeSpy, setModelSpy, promptSpy);

    const s1 = await service.createSession({
      id: "sess-skip-sync",
      title: "Skip unsupported sync",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
      mode: "ask",
    });

    await service.sendPrompt(s1.id, "hello");
    expect(setModeSpy).toHaveBeenCalledTimes(0);
    expect(setModelSpy).toHaveBeenCalledTimes(0);

    newSessionNoSupport.mockRestore();
    promptSpy.mockRestore();
    setModeSpy.mockRestore();
    setModelSpy.mockRestore();

    // 2. When advertised mode/model ARE present, -32602 Invalid params during startup sync is a non-fatal warning
    const warnEvents: string[] = [];
    const unsubWarn = service.onChange((event) => {
      if (event.type === "warning") {
        warnEvents.push(event.message);
      }
    });

    const invalidModeSpy = spyOn(AcpConnection.prototype, "setMode").mockRejectedValue(
      acp.RequestError.invalidParams({ reason: "mode temporarily rejected" }),
    );
    const invalidModelSpy = spyOn(AcpConnection.prototype, "setModel").mockRejectedValue(
      acp.RequestError.invalidParams({ reason: "model temporarily rejected" }),
    );
    spiesToRestore.push(invalidModeSpy, invalidModelSpy);

    const s2 = await service.createSession({
      id: "sess-warn-32602",
      title: "Warn on -32602 startup",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "mock-pro",
      mode: "plan",
    });

    const reply = await service.sendPrompt(s2.id, "proceed despite -32602");
    expect(reply.content).toBe("Hello echo:proceed despite -32602");
    expect(invalidModeSpy).toHaveBeenCalledTimes(1);
    expect(invalidModelSpy).toHaveBeenCalledTimes(1);
    expect(warnEvents.some((msg) => msg.includes("rejected initial mode 'plan'"))).toBe(true);
    expect(warnEvents.some((msg) => msg.includes("rejected initial model 'mock-pro'"))).toBe(true);
    expect(service.getSession(s2.id)?.status).toBe("idle");

    // Resume via loadSession also treats -32602 in syncModeAndModel as non-fatal warnings
    const resumed = await service.resumeSession(s2.id);
    expect(resumed.resumedVia).toBe("load");
    expect(resumed.warnings.some((msg) => msg.includes("rejected initial mode 'plan'"))).toBe(true);
    expect(resumed.warnings.some((msg) => msg.includes("rejected initial model 'mock-pro'"))).toBe(
      true,
    );

    // 3. Explicit user /mode and /model changes remain strictly rejected on -32602
    await expect(service.setMode(s2.id, "auto")).rejects.toThrow();
    await expect(service.setModel(s2.id, "default")).rejects.toThrow();
    expect(service.getSession(s2.id)?.mode).toBe("plan");
    expect(service.getSession(s2.id)?.activeModelId).toBe("mock-pro");

    unsubWarn();
    invalidModeSpy.mockRestore();
    invalidModelSpy.mockRestore();
  });

  test("bypasses warm fast-path when worktreePath is deleted mid-run and prunes closed connection subscriptions", async () => {
    const dir = createTempDir("loom-session-midrun-wt");
    const worktreeDir = createTempDir("loom-session-live-wt");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();

    let activeSubs = 0;
    const origOnEvent = AcpConnection.prototype.onEvent;
    const onEventSpy = spyOn(AcpConnection.prototype, "onEvent").mockImplementation(function (
      this: AcpConnection,
      cb,
    ) {
      activeSubs++;
      const realUnsub = origOnEvent.call(this, cb);
      return () => {
        activeSubs--;
        realUnsub();
      };
    });
    spiesToRestore.push(onEventSpy);

    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const loadSpy = spyOn(AcpConnection.prototype, "loadSession");
    const newSpy = spyOn(AcpConnection.prototype, "newSession");
    spiesToRestore.push(loadSpy, newSpy);

    const session = await service.createSession({
      id: "sess-midrun-wt",
      title: "Mid-run worktree delete",
      cwd: TEST_CWD,
      worktreePath: worktreeDir,
      worktreeBranch: "loom/sess-midrun-wt",
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });

    // Warm turn runs in worktreeDir
    const r1 = await service.sendPrompt(session.id, "turn in worktree");
    expect(r1.content).toBe("Hello echo:turn in worktree");
    expect(newSpy).toHaveBeenCalledTimes(1);
    expect(loadSpy).toHaveBeenCalledTimes(0);
    expect(activeSubs).toBe(1);

    const connInWorktree = pm.get(session.id, "agent-a");
    expect(connInWorktree).toBeDefined();

    // Delete worktreeDir mid-run while process is still warm
    rmSync(worktreeDir, { recursive: true, force: true });

    const warnings: string[] = [];
    service.onChange((event) => {
      if (event.type === "warning" && event.sessionId === session.id) {
        warnings.push(event.message);
      }
    });

    // Next turn must NOT take the warm fast-path on the newly spawned cwd process
    const r2 = await service.sendPrompt(session.id, "turn after worktree removed");
    expect(r2.content).toBe("Hello echo:turn after worktree removed");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(worktreeDir);
    expect(service.getSession(session.id)?.worktreePath).toBeNull();
    expect(loadSpy).toHaveBeenCalledTimes(1);
    const connInCwd = pm.get(session.id, "agent-a");
    expect(connInCwd).toBeDefined();
    expect(connInCwd).not.toBe(connInWorktree);
    expect(connInWorktree?.isClosed).toBe(true);
    // Old closed connection listener was pruned when attaching new connection
    expect(activeSubs).toBe(1);

    // Subsequent turn on the new cwd process uses the warm fast-path cleanly
    const r3 = await service.sendPrompt(session.id, "second turn in cwd");
    expect(r3.content).toBe("Hello echo:second turn in cwd");
    expect(loadSpy).toHaveBeenCalledTimes(1);

    // Verify clearWorktree and fatal crashes also prune/detach subscribedConnections
    const wt2 = createTempDir("loom-session-clear-wt");
    const sWt2 = await service.createSession({
      id: "sess-clear-wt",
      title: "Clear worktree prune",
      cwd: TEST_CWD,
      worktreePath: wt2,
      worktreeBranch: "loom/sess-clear-wt",
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    await service.sendPrompt(sWt2.id, "warm wt2");
    expect(activeSubs).toBe(2);
    await service.clearWorktree(sWt2.id);
    expect(activeSubs).toBe(1);

    const sCrash = await service.createSession({
      id: "sess-prune-crash",
      title: "Crash prune",
      cwd: TEST_CWD,
      activeAgentId: "agent-crash",
      activeModelId: "model-crash",
    });
    await expect(service.sendPrompt(sCrash.id, "boom")).rejects.toThrow(/mock agent fatal crash/);
    expect(activeSubs).toBe(1);
  });

  test("discovers available models from ACP session configOptions", async () => {
    const dir = createTempDir("loom-session-models");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const session = await service.createSession({
      title: "Models",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "default",
    });

    const models = await service.getAvailableModels(session.id);
    expect(models).toEqual([
      { id: "default", name: "Default", description: undefined },
      { id: "mock-pro", name: "Mock Pro", description: undefined },
    ]);
    // Persisted in SQLite for instant cold-start reads
    expect(db.getAgentModels("agent-a")).toEqual(models);
    expect(service.getCachedAvailableModels(session.id)).toEqual(models);
  });

  test("auto-titles default sessions on first prompt, supports manual rename, and deletes idle sessions", async () => {
    const dir = createTempDir("loom-session-titles");
    const db = new SessionDb(join(dir, "loom.db"));
    dbsToCleanup.push(db);
    const pm = new ProcessManager();
    managersToCleanup.push(pm);
    const registry = await createTestRegistry();
    const service = new SessionService({ db, registry, processManager: pm });
    servicesToCleanup.push(service);

    const s1 = await service.createSession({
      title: "New Session",
      cwd: TEST_CWD,
      activeAgentId: "agent-a",
      activeModelId: "model-a",
    });
    await service.sendPrompt(s1.id, "Fix the login redirect bug in auth middleware");
    expect(service.getSession(s1.id)?.title).toBe("Fix the login redirect bug in auth middleware");

    const renamed = service.renameSession(s1.id, "Auth Middleware Fix");
    expect(renamed.title).toBe("Auth Middleware Fix");
    expect(service.getSession(s1.id)?.title).toBe("Auth Middleware Fix");

    await service.deleteSession(s1.id);
    expect(service.getSession(s1.id)).toBeNull();
  });
});

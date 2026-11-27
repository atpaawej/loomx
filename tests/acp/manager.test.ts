import { afterEach, describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { AcpConnection, UnsupportedCapabilityError } from "../../src/acp/client";
import { ProcessManager } from "../../src/acp/manager";
import type { AcpEvent } from "../../src/types";

const MOCK_AGENT_PATH = resolve(import.meta.dir, "../fixtures/mock-acp-agent.ts");
const MOCK_COMMAND = ["bun", "run", MOCK_AGENT_PATH];
const TEST_CWD = resolve(import.meta.dir, "../..");

const managersToCleanup: ProcessManager[] = [];
const connectionsToCleanup: AcpConnection[] = [];

afterEach(async () => {
  await Promise.allSettled(managersToCleanup.splice(0).map((m) => m.shutdownAll()));
  await Promise.allSettled(connectionsToCleanup.splice(0).map((c) => c.close()));
});

describe("AcpConnection & ProcessManager", () => {
  test("streams text deltas, emits turn_done, and advertises fs=false and terminal=false", async () => {
    const manager = new ProcessManager();
    managersToCleanup.push(manager);

    const conn = await manager.acquire("sess-1", "mock", MOCK_COMMAND, TEST_CWD);
    expect(conn.supportsLoadSession).toBe(true);

    const events: AcpEvent[] = [];
    conn.onEvent((event) => events.push(event));

    const session = await conn.newSession(TEST_CWD);
    expect(session.sessionId).toBeTruthy();

    const promptRes = await conn.prompt(session.sessionId, "world");
    expect(promptRes.stopReason).toBe("end_turn");

    const text = events
      .filter((e): e is Extract<AcpEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    expect(text).toBe("Hello echo:world");
    expect(events[events.length - 1]).toEqual({
      type: "turn_done",
      sessionId: "sess-1",
      stopReason: "end_turn",
    });

    // Verify advertised clientCapabilities
    events.length = 0;
    await conn.prompt(session.sessionId, "REPORT_CAPS");
    const capsJson = events
      .filter((e): e is Extract<AcpEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    const caps = JSON.parse(capsJson);
    expect(caps.fs).toEqual({ readTextFile: false, writeTextFile: false });
    expect(caps.terminal).toBe(false);
  });

  test("handles permission request round-trip for allow-once, allow-session, and deny", async () => {
    const manager = new ProcessManager();
    managersToCleanup.push(manager);

    const conn = await manager.acquire("sess-perm", "mock", MOCK_COMMAND, TEST_CWD);
    const session = await conn.newSession(TEST_CWD);

    const runWithDecision = async (decision: "allow-once" | "allow-session" | "deny") => {
      const events: AcpEvent[] = [];
      const unsub = conn.onEvent((event) => {
        events.push(event);
        if (event.type === "permission_request") {
          expect(event.request.sessionId).toBe("sess-perm");
          expect(event.request.agentId).toBe("mock");
          expect(event.request.toolName).toBe("bash");
          expect(event.request.command).toBe("echo hello");
          expect(event.request.paths).toEqual([`${TEST_CWD}/README.md`]);
          void conn.replyPermission(event.request.requestId, decision);
        }
      });

      const res = await conn.prompt(session.sessionId, "NEED_PERMISSION");
      unsub();
      expect(res.stopReason).toBe("end_turn");
      return events
        .filter((e): e is Extract<AcpEvent, { type: "text_delta" }> => e.type === "text_delta")
        .map((e) => e.text)
        .join("");
    };

    expect(await runWithDecision("allow-once")).toContain("Permission granted: allow_once");
    expect(await runWithDecision("allow-session")).toContain("Permission granted: allow_always");
    expect(await runWithDecision("deny")).toContain("Permission denied");
  });

  test("emits error event instead of hanging when child process crashes mid-turn", async () => {
    const manager = new ProcessManager();
    managersToCleanup.push(manager);

    const conn = await manager.acquire("sess-crash", "mock", MOCK_COMMAND, TEST_CWD, {
      env: { CRASH_ON_PROMPT: "1" },
    });
    const session = await conn.newSession(TEST_CWD);

    const events: AcpEvent[] = [];
    conn.onEvent((event) => events.push(event));

    let promptError: unknown;
    try {
      await conn.prompt(session.sessionId, "trigger crash");
    } catch (err) {
      promptError = err;
    }

    expect(promptError).toBeInstanceOf(Error);
    const errorEvents = events.filter(
      (e): e is Extract<AcpEvent, { type: "error" }> => e.type === "error",
    );
    expect(errorEvents).toHaveLength(1);
    expect(errorEvents[0]?.sessionId).toBe("sess-crash");
    expect(errorEvents[0]?.code).toBe(1);
    expect(errorEvents[0]?.fatal).toBe(true);
    expect(errorEvents[0]?.message).toContain("mock agent fatal crash");
    expect(events.some((e) => e.type === "turn_done")).toBe(false);

    // Manager should evict the crashed process so a retry can acquire a fresh one
    expect(manager.get("sess-crash", "mock")).toBeUndefined();
    const recovered = await manager.acquire("sess-crash", "mock", MOCK_COMMAND, TEST_CWD);
    expect(recovered).not.toBe(conn);
    const recoveredSession = await recovered.newSession(TEST_CWD);
    const okRes = await recovered.prompt(recoveredSession.sessionId, "recovered");
    expect(okRes.stopReason).toBe("end_turn");
  });

  test("loadSession throws unsupported error when agent loadSession capability is false", async () => {
    const conn = new AcpConnection({
      command: MOCK_COMMAND,
      cwd: TEST_CWD,
      sessionId: "sess-noload",
      agentId: "mock",
      env: { MOCK_LOAD_SESSION: "0" },
    });
    connectionsToCleanup.push(conn);

    await conn.initialize();
    expect(conn.supportsLoadSession).toBe(false);

    let thrown: unknown;
    try {
      await conn.loadSession("native-123", TEST_CWD);
    } catch (err) {
      thrown = err;
    }
    expect(thrown).toBeInstanceOf(UnsupportedCapabilityError);
    expect((thrown as Error).message.toLowerCase()).toContain("loadsession");
  });

  test("supports loadSession, setMode, setModel, tool_call events, cancel, and ProcessManager lifecycle", async () => {
    const manager = new ProcessManager();
    managersToCleanup.push(manager);

    const conn1 = await manager.acquire("sess-life", "mock", MOCK_COMMAND, TEST_CWD);
    const conn1Again = await manager.acquire("sess-life", "mock", MOCK_COMMAND, TEST_CWD);
    expect(conn1Again).toBe(conn1);
    expect(manager.get("sess-life", "mock")).toBe(conn1);

    const created = await conn1.newSession(TEST_CWD);
    await conn1.loadSession(created.sessionId, TEST_CWD);

    await conn1.setMode(created.sessionId, "plan");
    await conn1.setModel(created.sessionId, "mock-pro");

    const events: AcpEvent[] = [];
    conn1.onEvent((e) => events.push(e));

    await conn1.prompt(created.sessionId, "STATE_CHECK");
    const stateText = events
      .filter((e): e is Extract<AcpEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    expect(stateText).toBe("mode=plan;model=mock-pro");

    // Tool call & diff updates
    events.length = 0;
    await conn1.prompt(created.sessionId, "WITH_TOOL");
    const toolCallEvent = events.find((e) => e.type === "tool_call");
    const toolUpdateEvent = events.find((e) => e.type === "tool_call_update");
    expect(toolCallEvent?.type).toBe("tool_call");
    expect(toolUpdateEvent?.type).toBe("tool_call_update");
    if (toolUpdateEvent?.type === "tool_call_update") {
      expect(toolUpdateEvent.status).toBe("completed");
      expect(toolUpdateEvent.diff).toContain("-const a = 1;");
      expect(toolUpdateEvent.diff).toContain("+const a = 2;");
      expect(toolUpdateEvent.output).toContain("Updated /tmp/app.ts");
    }

    // Cancel mid-turn
    events.length = 0;
    const slowPromise = conn1.prompt(created.sessionId, "SLOW_TURN");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await conn1.cancel(created.sessionId);
    const cancelRes = await slowPromise;
    expect(cancelRes.stopReason).toBe("cancelled");
    expect(events.some((e) => e.type === "turn_done" && e.stopReason === "cancelled")).toBe(true);

    // Release session removes and closes connection
    await manager.releaseSession("sess-life");
    expect(manager.get("sess-life", "mock")).toBeUndefined();
  });

  test("deduplicates concurrent acquire, isolates sessions, and handles spawn failures cleanly", async () => {
    const manager = new ProcessManager();
    managersToCleanup.push(manager);

    // Concurrent acquire calls for same (sessionId, agentId) share one connection
    const [c1, c2] = await Promise.all([
      manager.acquire("sess-a", "agent-1", MOCK_COMMAND, TEST_CWD),
      manager.acquire("sess-a", "agent-1", MOCK_COMMAND, TEST_CWD),
    ]);
    expect(c1).toBe(c2);

    const c3 = await manager.acquire("sess-a", "agent-2", MOCK_COMMAND, TEST_CWD);
    const c4 = await manager.acquire("sess-b", "agent-1", MOCK_COMMAND, TEST_CWD);
    expect(c3).not.toBe(c1);
    expect(c4).not.toBe(c1);

    // releaseSession only closes connections for that session
    await manager.releaseSession("sess-a");
    expect(manager.get("sess-a", "agent-1")).toBeUndefined();
    expect(manager.get("sess-a", "agent-2")).toBeUndefined();
    expect(manager.get("sess-b", "agent-1")).toBe(c4);

    // shutdownAll closes remaining connections
    await manager.shutdownAll();
    expect(manager.get("sess-b", "agent-1")).toBeUndefined();
    expect(c4.isClosed).toBe(true);

    // Spawn failure rejects cleanly and does not cache a broken entry
    let spawnErr: unknown;
    try {
      await manager.acquire("sess-bad", "bad", ["definitely-nonexistent-acp-bin-xyz"], TEST_CWD);
    } catch (err) {
      spawnErr = err;
    }
    expect(spawnErr).toBeInstanceOf(Error);
    expect(manager.get("sess-bad", "bad")).toBeUndefined();
  });

  test("cancel() resolves pending permission requests and allow-once does not widen or strand RPC", async () => {
    const manager = new ProcessManager();
    managersToCleanup.push(manager);

    const conn = await manager.acquire("sess-cancel-perm", "mock", MOCK_COMMAND, TEST_CWD);
    const session = await conn.newSession(TEST_CWD);

    // 1. cancel() while awaiting permission unblocks the turn cleanly
    const cancelEvents: AcpEvent[] = [];
    let pendingRequestId: string | undefined;
    let resolvePermSeen!: () => void;
    const permSeen = new Promise<void>((resolve) => {
      resolvePermSeen = resolve;
    });

    const unsubCancel = conn.onEvent((event) => {
      cancelEvents.push(event);
      if (event.type === "permission_request") {
        pendingRequestId = event.request.requestId;
        resolvePermSeen();
      }
    });

    const promptPromise = conn.prompt(session.sessionId, "NEED_PERMISSION");
    await permSeen;
    await conn.cancel(session.sessionId);

    const cancelRes = await promptPromise;
    unsubCancel();
    expect(cancelRes.stopReason).toBe("cancelled");
    expect(cancelEvents.some((e) => e.type === "turn_done" && e.stopReason === "cancelled")).toBe(
      true,
    );

    // Pending permission was cleaned up by cancel()
    expect(pendingRequestId).toBeTruthy();
    await expect(conn.replyPermission(pendingRequestId!, "allow-once")).rejects.toThrow(
      /No pending permission request/,
    );

    // 2. allow-once does not widen to allow_always, and a failed replyPermission preserves the pending request
    const alwaysOnlyEvents: AcpEvent[] = [];
    let secondRequestId: string | undefined;
    let resolveSecondSeen!: () => void;
    const secondSeen = new Promise<void>((resolve) => {
      resolveSecondSeen = resolve;
    });

    const unsubAlways = conn.onEvent((event) => {
      alwaysOnlyEvents.push(event);
      if (event.type === "permission_request") {
        secondRequestId = event.request.requestId;
        resolveSecondSeen();
      }
    });

    const secondPrompt = conn.prompt(session.sessionId, "NEED_ALWAYS_ONLY_PERMISSION");
    await secondSeen;

    await expect(conn.replyPermission(secondRequestId!, "allow-once")).rejects.toThrow(
      /No matching permission option/,
    );
    // Request was NOT deleted on failure, so replying with deny completes the turn cleanly
    await conn.replyPermission(secondRequestId!, "deny");
    const secondRes = await secondPrompt;
    unsubAlways();

    expect(secondRes.stopReason).toBe("end_turn");
    const replyText = alwaysOnlyEvents
      .filter((e): e is Extract<AcpEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.text)
      .join("");
    expect(replyText).toContain("Permission denied");
  });
});

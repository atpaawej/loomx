import { describe, expect, test } from "bun:test";
import { createInitialSession } from "../src/types";

describe("types", () => {
  test("createInitialSession sets default status and empty bindings", () => {
    const s = createInitialSession({
      id: "sess-1",
      title: "Fix auth",
      cwd: "/tmp/repo",
      activeAgentId: "claude",
      activeModelId: "opus-5.5",
    });
    expect(s.status).toBe("idle");
    expect(s.mode).toBe("ask");
    expect(s.worktreePath).toBeNull();
    expect(s.worktreeBranch).toBeNull();
    expect(s.agentBindings).toEqual({});
    expect(s.errorMessage).toBeNull();
    expect(s.createdAt).toBe(s.updatedAt);
  });

  test("createInitialSession respects optional overrides and clones agentBindings", () => {
    const bindings = { claude: "native-1" };
    const s = createInitialSession({
      id: "sess-2",
      title: "Add tests",
      cwd: "/tmp/repo",
      activeAgentId: "claude",
      activeModelId: "opus-5.5",
      mode: "accept-edits",
      worktreePath: "/tmp/wt/sess-2",
      worktreeBranch: "loom/sess-2",
      agentBindings: bindings,
      createdAt: 1700000000000,
    });
    bindings.claude = "mutated";
    expect(s.mode).toBe("accept-edits");
    expect(s.worktreePath).toBe("/tmp/wt/sess-2");
    expect(s.worktreeBranch).toBe("loom/sess-2");
    expect(s.agentBindings).toEqual({ claude: "native-1" });
    expect(s.createdAt).toBe(1700000000000);
    expect(s.updatedAt).toBe(1700000000000);
  });
});

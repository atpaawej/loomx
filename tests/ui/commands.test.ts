import { describe, expect, test } from "bun:test";
import { parseSlashCommand } from "../../src/ui/commands";

describe("parseSlashCommand", () => {
  test("treats removed /agent command as unknown", () => {
    expect(parseSlashCommand("/agent claude")).toEqual({
      type: "unknown",
      command: "agent",
      args: ["claude"],
      raw: "/agent claude",
    });
    expect(parseSlashCommand("/agent")).toEqual({
      type: "unknown",
      command: "agent",
      args: [],
      raw: "/agent",
    });
  });

  test("parses /model with and without model id", () => {
    expect(parseSlashCommand("/model opus-5.5")).toEqual({
      type: "model",
      modelId: "opus-5.5",
    });
    expect(parseSlashCommand("/model")).toEqual({
      type: "model",
    });
  });

  test("parses /new with optional --worktree flag and title", () => {
    expect(parseSlashCommand("/new --worktree fix bugs")).toEqual({
      type: "new",
      worktree: true,
      title: "fix bugs",
    });
    expect(parseSlashCommand('/new -w "refactor auth"')).toEqual({
      type: "new",
      worktree: true,
      title: "refactor auth",
    });
    expect(parseSlashCommand("/new fix bugs --worktree")).toEqual({
      type: "new",
      worktree: true,
      title: "fix bugs",
    });
    expect(parseSlashCommand("/new")).toEqual({
      type: "new",
      worktree: false,
    });
  });

  test("parses /worktree subcommands", () => {
    expect(parseSlashCommand("/worktree")).toEqual({
      type: "worktree",
    });
    expect(parseSlashCommand("/worktree status")).toEqual({
      type: "worktree",
      action: "status",
    });
    expect(parseSlashCommand("/worktree diff")).toEqual({
      type: "worktree",
      action: "diff",
    });
    expect(parseSlashCommand("/worktree merge feat: save work")).toEqual({
      type: "worktree",
      action: "merge",
      message: "feat: save work",
    });
    expect(parseSlashCommand("/worktree remove")).toEqual({
      type: "worktree",
      action: "remove",
    });
  });

  test("parses /sessions, /resume, /rename, /diff, /mode, /help, and /quit", () => {
    expect(parseSlashCommand("/sessions")).toEqual({ type: "sessions" });
    expect(parseSlashCommand("/sessions 2")).toEqual({ type: "sessions", target: "2" });
    expect(parseSlashCommand("/resume")).toEqual({ type: "resume" });
    expect(parseSlashCommand("/resume 2")).toEqual({ type: "resume", target: "2" });
    expect(parseSlashCommand("/rename")).toEqual({ type: "rename" });
    expect(parseSlashCommand("/rename Fix auth flow")).toEqual({
      type: "rename",
      title: "Fix auth flow",
    });
    expect(parseSlashCommand("/clear")).toEqual({ type: "clear" });
    expect(parseSlashCommand("/clear Auth Investigation")).toEqual({
      type: "clear",
      previousTitle: "Auth Investigation",
    });
    expect(parseSlashCommand("/diff")).toEqual({ type: "diff" });
    expect(parseSlashCommand("/mode auto")).toEqual({ type: "mode", mode: "auto" });
    expect(parseSlashCommand("/mode")).toEqual({ type: "mode" });
    expect(parseSlashCommand("/help")).toEqual({ type: "help" });
    expect(parseSlashCommand("/quit")).toEqual({ type: "quit" });
    expect(parseSlashCommand("/exit")).toEqual({ type: "quit" });
  });

  test("marks unrecognized slash commands as unknown and treats normal text as prompt", () => {
    expect(parseSlashCommand("/frobnicate arg1")).toEqual({
      type: "unknown",
      command: "frobnicate",
      args: ["arg1"],
      raw: "/frobnicate arg1",
    });

    expect(parseSlashCommand("explain how ACP works")).toEqual({
      type: "prompt",
      text: "explain how ACP works",
    });

    expect(parseSlashCommand("/tmp/my/file.ts")).toEqual({
      type: "prompt",
      text: "/tmp/my/file.ts",
    });

    expect(parseSlashCommand("line one\nline two")).toEqual({
      type: "prompt",
      text: "line one\nline two",
    });
  });
});

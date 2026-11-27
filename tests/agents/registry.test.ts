import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { AgentRegistry } from "../../src/agents/registry";

const tempFiles: string[] = [];

afterEach(() => {
  while (tempFiles.length > 0) {
    const file = tempFiles.pop();
    if (file) {
      rmSync(file, { force: true });
    }
  }
});

describe("AgentRegistry", () => {
  test("detects installed native ACP agents and falls back to bunx for adapter packages", async () => {
    const fakeWhich = (bin: string) =>
      bin === "agy" || bin === "claude" || bin === "bunx" ? `/usr/bin/${bin}` : null;
    const registry = new AgentRegistry({ whichFn: fakeWhich, configPath: "/nonexistent/agents.json" });
    await registry.load();

    const agy = registry.get("agy");
    expect(agy?.available).toBe(true);
    expect(agy?.command).toEqual(["agy", "acp"]);

    const claude = registry.get("claude");
    expect(claude?.available).toBe(true);
    expect(claude?.command).toEqual(["bunx", "@agentclientprotocol/claude-agent-acp"]);

    const opencode = registry.get("opencode");
    expect(opencode?.available).toBe(false);
    expect(opencode?.installHint).toContain("opencode");
  });

  test("merges custom agents from configPath", async () => {
    const tmp = `/tmp/loom-agents-${Date.now()}.json`;
    tempFiles.push(tmp);
    await Bun.write(
      tmp,
      JSON.stringify({ agents: [{ id: "custom", name: "Custom", command: ["my-acp"], models: ["m1"] }] }),
    );
    const registry = new AgentRegistry({ whichFn: (b) => (b === "my-acp" ? "/bin/my-acp" : null), configPath: tmp });
    await registry.load();
    expect(registry.get("custom")?.available).toBe(true);
    expect(registry.resolveCommand("custom")).toEqual(["my-acp"]);
  });

  test("prefers acpBinary over bunx when requiresBinary and acpBinary are both on PATH", async () => {
    const fakeWhich = (bin: string) =>
      bin === "codex" || bin === "codex-acp" || bin === "bunx" ? `/usr/bin/${bin}` : null;
    const registry = new AgentRegistry({ whichFn: fakeWhich, configPath: "/nonexistent/agents.json" });
    await registry.load();

    const codex = registry.get("codex");
    expect(codex?.available).toBe(true);
    expect(codex?.command).toEqual(["codex-acp"]);
    expect(registry.resolveCommand("codex")).toEqual(["codex-acp"]);
  });

  test("marks adapter agents unavailable when requiresBinary is missing even if bunx is present", async () => {
    const fakeWhich = (bin: string) => (bin === "bunx" ? "/usr/bin/bunx" : null);
    const registry = new AgentRegistry({ whichFn: fakeWhich, configPath: "/nonexistent/agents.json" });
    await registry.load();

    const pi = registry.get("pi");
    expect(pi?.available).toBe(false);
    expect(pi?.command).toBeUndefined();
    expect(pi?.installHint).toBeTruthy();
    expect(registry.resolveCommand("pi")).toBeNull();
    expect(registry.resolveCommand("nonexistent")).toBeNull();
  });

  test("resolves pi via bunx when pi and bunx are installed, and lists all built-in agents", async () => {
    const fakeWhich = (bin: string) =>
      bin === "pi" || bin === "opencode" || bin === "bunx" ? `/usr/bin/${bin}` : null;
    const registry = new AgentRegistry({ whichFn: fakeWhich, configPath: "/nonexistent/agents.json" });
    await registry.load();

    const pi = registry.get("pi");
    expect(pi?.available).toBe(true);
    expect(pi?.command).toEqual(["bunx", "pi-acp"]);

    const opencode = registry.get("opencode");
    expect(opencode?.available).toBe(true);
    expect(opencode?.command).toEqual(["opencode", "acp"]);

    const ids = registry.list().map((a) => a.id);
    expect(ids).toEqual(["agy", "opencode", "claude", "codex", "pi"]);
  });

  test("allows custom config to override a built-in agent", async () => {
    const tmp = `/tmp/loom-agents-override-${Date.now()}.json`;
    tempFiles.push(tmp);
    await Bun.write(
      tmp,
      JSON.stringify({
        agents: [
          {
            id: "claude",
            name: "Claude Custom",
            command: ["custom-claude-acp", "--stdio"],
            models: ["claude-opus-4"],
          },
        ],
      }),
    );
    const fakeWhich = (bin: string) => (bin === "custom-claude-acp" ? "/usr/local/bin/custom-claude-acp" : null);
    const registry = new AgentRegistry({ whichFn: fakeWhich, configPath: tmp });
    await registry.load();

    const claude = registry.get("claude");
    expect(claude?.name).toBe("Claude Custom");
    expect(claude?.available).toBe(true);
    expect(claude?.command).toEqual(["custom-claude-acp", "--stdio"]);
    expect(claude?.models).toEqual(["claude-opus-4"]);
  });
});

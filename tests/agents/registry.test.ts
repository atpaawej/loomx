import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { AgentRegistry } from "../../src/agents/registry";

const tempFiles: string[] = [];

function createTempConfigPath(prefix: string): string {
  const path = `/tmp/${prefix}-${crypto.randomUUID()}.json`;
  tempFiles.push(path);
  return path;
}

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
    const tmp = createTempConfigPath("loom-agents");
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
      bin === "pi" || bin === "opencode" || bin === "grok" || bin === "bunx"
        ? `/usr/bin/${bin}`
        : null;
    const registry = new AgentRegistry({ whichFn: fakeWhich, configPath: "/nonexistent/agents.json" });
    await registry.load();

    const pi = registry.get("pi");
    expect(pi?.available).toBe(true);
    expect(pi?.command).toEqual(["bunx", "pi-acp"]);

    const opencode = registry.get("opencode");
    expect(opencode?.available).toBe(true);
    expect(opencode?.command).toEqual(["opencode", "acp"]);

    const grok = registry.get("grok");
    expect(grok?.available).toBe(true);
    expect(grok?.command).toEqual(["grok", "agent", "stdio"]);

    const ids = registry.list().map((a) => a.id);
    expect(ids).toEqual(["agy", "opencode", "claude", "codex", "pi", "grok"]);
  });

  test("allows custom config to override a built-in agent command", async () => {
    const tmp = createTempConfigPath("loom-agents-override");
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

  test("preserves command on partial custom override of a command-based built-in preset", async () => {
    const tmp = createTempConfigPath("loom-agents-partial");
    await Bun.write(
      tmp,
      JSON.stringify({
        agents: [
          {
            id: "agy",
            models: ["gemini-2.5-flash"],
            defaultModel: "gemini-2.5-flash",
          },
        ],
      }),
    );
    const fakeWhich = (bin: string) => (bin === "agy" ? "/usr/bin/agy" : null);
    const registry = new AgentRegistry({ whichFn: fakeWhich, configPath: tmp });
    await registry.load();

    const agy = registry.get("agy");
    expect(agy?.name).toBe("Antigravity");
    expect(agy?.available).toBe(true);
    expect(agy?.command).toEqual(["agy", "acp"]);
    expect(agy?.models).toEqual(["gemini-2.5-flash"]);
    expect(agy?.defaultModel).toBe("gemini-2.5-flash");
    expect(registry.resolveCommand("agy")).toEqual(["agy", "acp"]);
  });

  test("safely ignores malformed config JSON and invalid agent entries", async () => {
    const malformedPath = createTempConfigPath("loom-agents-malformed");
    await Bun.write(malformedPath, "{ not valid json");

    const malformedRegistry = new AgentRegistry({
      whichFn: (bin) => (bin === "agy" ? "/usr/bin/agy" : null),
      configPath: malformedPath,
    });
    await malformedRegistry.load();
    expect(malformedRegistry.get("agy")?.available).toBe(true);
    expect(malformedRegistry.list().map((a) => a.id)).toEqual(["agy", "opencode", "claude", "codex", "pi", "grok"]);

    const invalidEntriesPath = createTempConfigPath("loom-agents-invalid-entries");
    await Bun.write(
      invalidEntriesPath,
      JSON.stringify({
        agents: [
          null,
          "bad-entry",
          { id: "", name: "Empty ID" },
          { id: "missing-name" },
          { id: "valid-custom", name: "Valid Custom", command: ["valid-bin"] },
        ],
      }),
    );

    const invalidEntriesRegistry = new AgentRegistry({
      whichFn: (bin) => (bin === "valid-bin" ? "/usr/bin/valid-bin" : null),
      configPath: invalidEntriesPath,
    });
    await invalidEntriesRegistry.load();
    expect(invalidEntriesRegistry.get("missing-name")).toBeUndefined();
    expect(invalidEntriesRegistry.get("valid-custom")?.available).toBe(true);
    expect(invalidEntriesRegistry.get("valid-custom")?.models).toEqual([]);
  });
});

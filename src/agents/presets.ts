import type { AgentConfig } from "../types";

export const BUILT_IN_AGENTS: AgentConfig[] = [
  {
    id: "agy",
    name: "Antigravity",
    command: ["agy", "acp"],
    requiresBinary: "agy",
    models: [],
    installHint: "Install Antigravity CLI and ensure 'agy' is on PATH.",
    description: "Antigravity coding agent via native ACP subcommand",
  },
  {
    id: "opencode",
    name: "OpenCode",
    command: ["opencode", "acp"],
    requiresBinary: "opencode",
    models: [],
    installHint: "Install OpenCode CLI (opencode) and ensure 'opencode' is on PATH.",
    description: "OpenCode terminal coding agent via native ACP subcommand",
  },
  {
    id: "claude",
    name: "Claude Code",
    requiresBinary: "claude",
    acpBinary: "claude-agent-acp",
    acpPackage: "@agentclientprotocol/claude-agent-acp",
    models: [],
    installHint:
      "Install Claude Code ('claude') and ensure 'claude-agent-acp' or 'bunx' is on PATH.",
    description: "Anthropic Claude Code via ACP adapter",
  },
  {
    id: "codex",
    name: "Codex",
    requiresBinary: "codex",
    acpBinary: "codex-acp",
    acpPackage: "@agentclientprotocol/codex-acp",
    models: [],
    installHint: "Install OpenAI Codex CLI ('codex') and ensure 'codex-acp' or 'bunx' is on PATH.",
    description: "OpenAI Codex CLI via ACP adapter",
  },
  {
    id: "pi",
    name: "Pi",
    requiresBinary: "pi",
    acpBinary: "pi-acp",
    acpPackage: "pi-acp",
    models: [],
    installHint: "Install Pi CLI ('pi') and ensure 'pi-acp' or 'bunx' is on PATH.",
    description: "Pi coding agent via ACP adapter",
  },
  {
    id: "grok",
    name: "Grok Build",
    command: ["grok", "agent", "stdio"],
    requiresBinary: "grok",
    models: [],
    installHint:
      "Install Grok Build CLI ('grok' / @xai-official/grok) and ensure 'grok' is on PATH.",
    description: "xAI Grok Build coding agent via native ACP stdio subcommand",
  },
];

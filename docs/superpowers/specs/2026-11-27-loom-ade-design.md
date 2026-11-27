# Loom — Terminal Agentic Development Environment (ADE) Design

## Intent & Why

Developers using multiple AI coding agents (`claude`, `agy`, `opencode`, `codex`, `pi`, etc.) currently have to bounce between separate CLIs, each with its own TUI, keybindings, session history, and workflow. There is no single terminal workspace where you can code with any agent under the hood, switch agents or models mid-session without losing context, and run multiple agent tasks concurrently.

**Loom** is a terminal-based ADE that solves this by owning the unified coding session, workspace UI, and multi-session orchestration while driving real coding agents underneath via the **Agent Client Protocol (ACP)**.

## Goals, Non-Goals, and Anti-Goals

### Goals
- **Unified terminal ADE (fx-inspired):** Scrollback-first, Unix-like terminal UI—prints turns, tool calls, and inline diffs into normal terminal scrollback (preserving native text selection, search, and `tmux` ergonomics) with a minimal live bottom composer, agent/model picker, permission prompts, and background-session status strip.
- **Pure ACP client:** Communicate with any ACP-compatible agent over JSON-RPC stdio—supporting native ACP servers (`agy acp`, `opencode acp`), official/community ACP adapters (`@agentclientprotocol/claude-agent-acp`, `@agentclientprotocol/codex-acp`, `pi-acp`), and custom/ACP Registry entries.
- **Mid-session agent & model switching:** Pick an agent and model per turn (e.g., Opus 5.5 via Claude Code, then Gemini 4 Neon via Antigravity) within the *same* Loom session, preserving context across switches.
- **Concurrent multi-session orchestration:** Run multiple independent sessions in parallel (e.g., Task A in Session 1, Task B in Session 2) with live status indicators and optional git worktree isolation.

### Non-Goals (v1)
- Re-implementing a custom LLM tool-execution loop or managing raw model API keys directly (each agent keeps its own auth, subscriptions, tools, and MCP/plugin setup).
- Web or desktop GUI (terminal TUI only for v1).
- Autonomous agent-to-agent swarm graphs (v1 focuses on human-directed concurrent sessions and mid-session switching).

### Anti-Goals
- Maintaining bespoke `stream-json` or TUI scrapers per agent CLI when ACP is available.
- Hiding or auto-bypassing agent permission prompts without explicit user consent.

## Constraints
- Target environment: Linux/macOS terminal, built on **Bun** (`bun` 1.4+ is available on the target machine, along with `node` v24+).
- Must work out of the box with agents already installed (`agy`, `opencode`, `claude`) and gracefully report missing binaries/adapters for optional agents (`codex`, `pi`) with install hints.
- Must respect ACP's permission model (`session/request_permission`) and execution modes (`ask`, `accept-edits`, `auto`, `plan` where supported).

## Approaches Considered

1. **Pure ACP Client + ADE (Chosen)**
   Loom owns the TUI, canonical session history, and multi-session/worktree lifecycle, and talks to every agent exclusively through ACP over stdio (native `acp` subcommands or ACP bridge packages).
   - *Why chosen:* All target agents (`agy`, `opencode`, `claude`, `codex`, `pi`) support ACP natively or via official/community adapters. This eliminates per-CLI protocol maintenance while enabling one unified UI, mid-session agent switching, and multi-session orchestration.

2. **PTY Multiplexer ("tmux for agents") (Rejected)**
   Embeds each agent's native interactive CLI inside a PTY pane with a session sidebar.
   - *Why rejected:* Still exposes 5 inconsistent UIs and cannot switch agents mid-session with shared context.

3. **Direct LLM API + Custom Agent Loop (Rejected)**
   Bypasses agent CLIs and calls Anthropic/Google/OpenAI APIs directly.
   - *Why rejected:* Discards the user's actual coding agents, subscriptions, and existing harnesses.

## Architecture & Key Decisions

### Stack (Proposed Calls)
- **Runtime & Language:** TypeScript on **Bun** (fast startup, native TS, built-in `bun:sqlite`).
- **ACP SDK:** `@agentclientprotocol/sdk` for JSON-RPC stdio client communication.
- **TUI Framework:** **Ink** (React for CLIs) for declarative terminal layout, input handling, and streaming updates.
- **Persistence:** SQLite (`~/.local/share/loom/loom.db`) via `bun:sqlite`.

### Core Modules
1. **Agent Registry & Discovery (`src/agents/`)**
   - Detects installed CLIs on `PATH` and loads user-defined agents from `~/.config/loom/agents.json`.
   - Built-in presets for `agy` (`agy acp`), `opencode` (`opencode acp`), `claude` (`@agentclientprotocol/claude-agent-acp`), `codex` (`@agentclientprotocol/codex-acp`), and `pi` (`pi-acp`), plus support for adding any ACP-compatible command or installing from the ACP Registry.
   - *[Our call]* Provision npm-packaged ACP adapters automatically via `bunx` when not already on `PATH`, showing a clear first-run status indicator.
   - Queries available models per agent via ACP capabilities/model-list where exposed, falling back to configured model lists.

2. **ACP Client & Process Manager (`src/acp/`)**
   - Spawns and supervises ACP child processes over stdio per active agent binding.
   - *[Our call]* Advertise `fs: false` and `terminal: false` client capabilities in v1—let each agent execute its own file/shell tools in the session's `cwd`, and render diffs/output from ACP tool-call updates.
   - Handles `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`, mode/model selection, and incoming ACP requests (streaming text/tool updates and permission prompts).
   - *[Our call]* Keep active ACP child processes alive for the current Loom run for instant mid-session switch-back, and terminate them cleanly on session close or Loom exit.

3. **Canonical Session, Resume & Context Handoff (`src/sessions/`)**
   - Loom stores the canonical thread (user prompts, assistant responses, tool call summaries, file edits, and agent-switch markers) in SQLite.
   - Each Loom session tracks its `activeAgentId`, `activeModelId`, `cwd`, optional `worktreePath`, and a map of `agentId -> nativeSessionId`.
   - **Live resume across restarts:** Reopening Loom lets you pick any saved session and continue coding. Loom re-spawns the active agent and restores context via `session/load` if supported, falling back to `session/new` with the saved handoff summary if not (and handles missing/deleted worktree paths gracefully).
   - **Mid-session switch:** When switching from Agent A to Agent B:
     - If Agent B has never run in this Loom session, Loom starts a new ACP session (`session/new`) and prepends a compact handoff context block (goal, recent turns summary, modified files) to the next prompt.
     - If Agent B *has* run earlier in this Loom session, Loom resumes it via `session/load` (if supported by that agent) and injects a delta summary of what happened while Agent A was active.

4. **Workspace & Worktree Manager (`src/workspace/`)**
   - By default, new sessions run directly in the current working directory without creating a git worktree.
   - Users can explicitly opt in to worktree isolation (e.g., via `/new --worktree` or a toggle in the new-session dialog), which creates an isolated git worktree (e.g., `~/.local/share/loom/worktrees/<repo>-<session-id>`) on a new branch.
   - *[Our call]* Keep the merge-back/cleanup flow simple in v1: prompt to commit dirty worktree changes if needed, run `git merge` / `cherry-pick` back to the target branch, and abort cleanly for manual shell resolution if a conflict occurs.

5. **Terminal ADE UI (`src/ui/`) — `fx`-inspired, scrollback-first**
   - **No alternate-screen takeover:** Uses Ink's `<Static>` output for completed turns, tool-call summaries, and unified diffs so everything lives in native terminal scrollback (native copy, scroll, search, and `tmux` just work).
   - **Live Stream & Inline Approvals:** Only the active streaming response and any pending permission prompt (`Allow once`, `Allow session`, `Deny`) render dynamically above the composer.
   - **Compact Bottom Chrome:**
     - A single-line **Session & Agent Strip** showing concurrent sessions and their live state (e.g., `● #1 claude/opus-5.5 (idle)  ◐ #2 agy/gemini-4-neon (running)  ! #3 opencode (approval)`), so you can see background tasks at a glance without a heavy sidebar.
     - A clean **Composer** with multi-line input and slash commands (`/agent`, `/model`, `/new`, `/worktree`, `/mode`, `/diff`, `/sessions`) plus quick keyboard shortcuts to switch sessions or agents.
   - **Session Switching:** Switching to another session prints a clean divider and replays its recent turns into scrollback, then attaches the live stream to that session.

## Left to the Builder
- Exact SQLite schema and migration structure.
- Exact summarization/truncation heuristic for the mid-session handoff context block.
- Exact keybinding map, theme colors, and Ink component hierarchy.
- ACP Registry remote catalog fetch/caching details.

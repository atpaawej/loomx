# AGENTS.md — Loomx

This project is **loomx** (`@loom-labs/loomx`), a scrollback-first terminal ADE for driving multiple ACP coding agents. Always refer to the product and CLI as **loomx** (never `loom`).

## Core Architecture & UI Guidelines

### 1. ACP Data Normalization (T3 Code Pattern)
- **Normalize at the boundary:** Raw ACP `session/update` notifications (`tool_call`, `tool_call_update`, `agent_thought_chunk`, `agent_message_chunk`) are unpredictable in `title`, `name`, and `rawInput` across agents and MCP servers, while `ToolKind`, `ToolCallStatus`, and `ToolCallContent` are finite.
- Preserve all ACP fields (`toolCallId`, `name`, `kind`, `status`, `title`, `locations`, `rawInput`, `rawOutput`, `content`) across `tool_call` and `tool_call_update` upserts in `src/acp/client.ts` and `src/sessions/service.ts`.
- Derive UI-ready representations via pure helper functions (like T3 Code's `AcpToolCallState` / `deriveWorkLogEntries`) rather than ad-hoc regexes inside React components.

### 2. Terminal UI & Scrollback (`vercel-labs/fx` Pattern)
- **Scrollback-first:** Render completed history inside Ink's `<Static>` log. Keep Ink's dynamic redraw region strictly bounded below `terminalRows` (counting actual wrapped lines, diffs, and error snippets) so cursor-up redraws never corrupt scrollback.
- **Monochrome-first palette (`FX_THEME`):** Use xterm-256 grayscale (`divider`, `muted`, `text`, `subtle`, `bright`) for UI chrome; reserve semantic colors strictly for diffs (`diffAdded`, `diffRemoved`, `diffHeader`, `diffHunk`) and errors (`error`).
- **Ordered segments:** Preserve chronological interleaving of `thought`, `tools`, and `text` segments both during live streaming and in persisted `Turn` records.
- **Tool call presentation:**
  - Single tool calls: `● <Verb> <Target> [+N -M] [✓|✗|spinner]`.
  - Multiple tool calls: `fx`-style `StoryHeader` (`● Edited a file, ran commands`) with `├` / `└` tree connectors and condensed consecutive/bucketed `read` and `execute` rows.
  - Keep completed/running rows 1-line (+ bounded diff for edits); show 1–3 error lines only on `failed` calls.
- **Thinking presentation:** Stream `agent_thought_chunk` as a dimmed, bounded live tail while active, and collapse cleanly once finished.

### 3. Verification
- Run `bun run typecheck && bun test` before finishing any change.

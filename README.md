# loomx

Scrollback-first terminal ADE for driving multiple ACP coding agents (`agy`, `opencode`, `claude`, `codex`, `pi`, `grok`, and custom ACP agents) from one unified interface.

## Requirements

- [Bun](https://bun.sh) `>= 1.2.0`
- At least one ACP-compatible agent installed on `PATH`

## Install & Run

```bash
bun add -g @loom-labs/loomx
loomx
```

Or run directly without global install:

```bash
bunx @loom-labs/loomx
```

Check environment and detected agents:

```bash
loomx doctor
```

## CLI Usage

```text
loomx                      Start a new session in the current directory
loomx --resume [id]        Open session picker or resume a specific session id
loomx -c, --continue       Resume the most recent session in the current directory
loomx -w, --worktree       Isolate new session in a git worktree
loomx -a, --agent <id>     Initial agent id
loomx -m, --model <id>     Initial model id
loomx --mode <mode>        ask | accept-edits | auto | plan
loomx doctor               Check installed ACP agents, git, and session DB
```

## Slash Commands

- `/help` — Browse commands by category
- `/model` — Tabbed agent + model picker (`Tab`/`←`/`→` switch agent, `↑`/`↓` select model)
- `/mode [ask|accept-edits|auto|plan]` — Set execution/approval mode (`Shift+Tab` cycles)
- `/new [--worktree] [title]` — Start a fresh session
- `/sessions` / `/resume` — Switch, rename (`r`), or delete (`d`) saved sessions
- `/rename [title]` — Rename the active session
- `/clear [name]` — Clear conversation and start a fresh session (saving the previous one)
- `/diff` — Show unified diff for the active workspace
- `/worktree` — Manage session git worktree (`status`, `diff`, `merge`, `remove`)
- `/quit` — Exit Loomx cleanly

## License

MIT

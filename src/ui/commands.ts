export type WorktreeCommandAction = "status" | "diff" | "merge" | "remove" | "create";

export type SlashCommand =
  | { type: "model"; modelId?: string }
  | { type: "new"; worktree: boolean; title?: string }
  | { type: "worktree"; action?: WorktreeCommandAction | string; message?: string }
  | { type: "mode"; mode?: string }
  | { type: "diff" }
  | { type: "sessions"; target?: string }
  | { type: "resume"; target?: string }
  | { type: "rename"; title?: string }
  | { type: "clear"; previousTitle?: string }
  | { type: "help" }
  | { type: "quit" }
  | { type: "unknown"; command: string; args: string[]; raw: string }
  | { type: "prompt"; text: string };

export type SlashCommandCategory = "General" | "Session" | "Model" | "Workspace";

export interface SlashCommandMeta {
  name: string;
  usage: string;
  description: string;
  category: SlashCommandCategory;
}

export const SLASH_COMMANDS: readonly SlashCommandMeta[] = [
  {
    name: "help",
    usage: "/help",
    description: "show available slash commands",
    category: "General",
  },
  {
    name: "quit",
    usage: "/quit",
    description: "exit the interactive shell",
    category: "General",
  },
  {
    name: "new",
    usage: "/new [--worktree] [title]",
    description: "start a fresh session",
    category: "Session",
  },
  {
    name: "sessions",
    usage: "/sessions [index|id]",
    description: "manage, rename, delete, or switch sessions",
    category: "Session",
  },
  {
    name: "resume",
    usage: "/resume [index|id]",
    description: "resume a saved session",
    category: "Session",
  },
  {
    name: "rename",
    usage: "/rename [title]",
    description: "rename the active session",
    category: "Session",
  },
  {
    name: "clear",
    usage: "/clear [name]",
    description: "clear conversation and start fresh",
    category: "Session",
  },
  {
    name: "model",
    usage: "/model [id]",
    description: "switch active agent or model",
    category: "Model",
  },
  {
    name: "mode",
    usage: "/mode [ask|accept-edits|auto|plan]",
    description: "set execution/approval mode",
    category: "General",
  },
  {
    name: "diff",
    usage: "/diff",
    description: "show unified diff for active workspace",
    category: "Workspace",
  },
  {
    name: "worktree",
    usage: "/worktree [status|diff|merge|remove]",
    description: "manage session git worktree",
    category: "Workspace",
  },
] as const;

const SLASH_COMMAND_HEADER_RE = /^\/([a-zA-Z?][a-zA-Z0-9_-]*)(?:[ \t]+([\s\S]*))?$/;

function tokenizeArgs(rawArgs: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let inToken = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const ch = rawArgs[i]!;
    if (quote) {
      if (ch === "\\" && i + 1 < rawArgs.length && rawArgs[i + 1] === quote) {
        current += quote;
        i++;
      } else if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  if (inToken) {
    tokens.push(current);
  }

  return tokens;
}

/**
 * Parses raw composer input into either a structured slash command or a normal user prompt.
 * File paths like `/tmp/foo.ts` and multi-line non-command text are preserved as prompts.
 */
export function parseSlashCommand(input: string): SlashCommand {
  const trimmed = input.trim();
  if (!trimmed.startsWith("/")) {
    return { type: "prompt", text: trimmed };
  }

  const firstNewline = trimmed.indexOf("\n");
  if (firstNewline !== -1) {
    return { type: "prompt", text: trimmed };
  }

  const firstSpace = trimmed.search(/\s/);
  const head = firstSpace === -1 ? trimmed : trimmed.slice(0, firstSpace);
  // Treat POSIX paths such as /tmp/file.ts as plain prompt text rather than unknown commands.
  if (head.slice(1).includes("/")) {
    return { type: "prompt", text: trimmed };
  }

  const match = SLASH_COMMAND_HEADER_RE.exec(trimmed);
  if (!match) {
    return { type: "prompt", text: trimmed };
  }

  const command = match[1]!.toLowerCase();
  const rest = (match[2] ?? "").trim();
  const args = rest ? tokenizeArgs(rest) : [];

  switch (command) {
    case "model": {
      const cmd: SlashCommand = { type: "model" };
      if (args[0]) {
        cmd.modelId = args[0];
      }
      return cmd;
    }

    case "new": {
      let worktree = false;
      const titleParts: string[] = [];
      for (const token of args) {
        if (token === "--worktree" || token === "-w") {
          worktree = true;
        } else {
          titleParts.push(token);
        }
      }
      const cmd: SlashCommand = { type: "new", worktree };
      const title = titleParts.join(" ").trim();
      if (title) {
        cmd.title = title;
      }
      return cmd;
    }

    case "worktree": {
      if (args.length === 0) {
        return { type: "worktree" };
      }
      const action = args[0]!.toLowerCase();
      const message = args.slice(1).join(" ").trim();
      const cmd: SlashCommand = { type: "worktree", action };
      if (message) {
        cmd.message = message;
      }
      return cmd;
    }

    case "mode": {
      const cmd: SlashCommand = { type: "mode" };
      if (args[0]) {
        cmd.mode = args[0].toLowerCase();
      }
      return cmd;
    }

    case "diff":
      return { type: "diff" };

    case "sessions": {
      const cmd: SlashCommand = { type: "sessions" };
      if (args.length > 0) {
        cmd.target = args.join(" ");
      }
      return cmd;
    }

    case "resume": {
      const cmd: SlashCommand = { type: "resume" };
      if (args.length > 0) {
        cmd.target = args.join(" ");
      }
      return cmd;
    }

    case "rename": {
      const cmd: SlashCommand = { type: "rename" };
      if (rest.trim()) {
        cmd.title = rest.trim();
      }
      return cmd;
    }

    case "clear": {
      const cmd: SlashCommand = { type: "clear" };
      if (rest.trim()) {
        cmd.previousTitle = rest.trim();
      }
      return cmd;
    }

    case "help":
    case "?":
      return { type: "help" };

    case "quit":
    case "exit":
      return { type: "quit" };

    default:
      return {
        type: "unknown",
        command,
        args,
        raw: trimmed,
      };
  }
}

/**
 * Returns slash-command hint entries matching the current single-line `/` input prefix.
 */
export function getCommandHints(input: string): SlashCommandMeta[] {
  if (!input.startsWith("/") || input.includes("\n")) {
    return [];
  }
  const token = input.slice(1).split(/\s+/)[0]?.toLowerCase() ?? "";
  if (token.includes("/")) {
    return [];
  }
  return SLASH_COMMANDS.filter((cmd) => cmd.name.startsWith(token));
}

/**
 * Formats the `/help` reference block rendered into terminal scrollback.
 */
export function formatHelpText(): string {
  const commandLines = SLASH_COMMANDS.map(
    (cmd) => `  ${cmd.usage.padEnd(32)} ${cmd.description}`,
  );
  return [
    "Commands:",
    ...commandLines,
    "",
    "Keybindings:",
    "  Enter                            Submit prompt",
    "  Ctrl+J / Shift+Enter             Insert newline",
    "  Tab                              Complete slash command",
    "  Ctrl+N / Ctrl+P                  Switch next / previous session",
    "  Esc                              Cancel active turn or close picker",
    "  Ctrl+C                           Exit Loomx cleanly",
  ].join("\n");
}

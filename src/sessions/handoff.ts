import type { ToolCallRecord, Turn } from "../types";

const MAX_HANDOFF_TURNS = 10;
const MAX_TURN_CHARS = 600;
const MAX_MODIFIED_FILES = 30;

const MODIFICATION_KINDS = new Set(["edit", "write", "delete", "create", "rename", "move"]);
const READ_ONLY_KINDS = new Set(["read", "search", "fetch", "think"]);
const PATH_KEYS = ["path", "filePath", "file_path", "targetFile", "target_file"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isModificationToolCall(toolCall: ToolCallRecord): boolean {
  if (toolCall.diff && toolCall.diff.trim().length > 0) {
    return true;
  }
  const kind = toolCall.kind?.toLowerCase();
  if (kind && MODIFICATION_KINDS.has(kind)) {
    return true;
  }
  if (kind && READ_ONLY_KINDS.has(kind)) {
    return false;
  }
  return /\b(edit|write|patch|modify|delete|create|rename|update)\b/i.test(toolCall.title);
}

function extractDiffPaths(diff: string): string[] {
  const paths: string[] = [];
  for (const line of diff.split("\n")) {
    const match = /^(?:---|\+\+\+) (?:a\/|b\/)?(.+)$/.exec(line);
    const candidate = match?.[1]?.trim();
    if (candidate && candidate !== "/dev/null") {
      paths.push(candidate);
    }
  }
  return paths;
}

function extractModifiedFiles(turns: Turn[]): string[] {
  const files: string[] = [];
  const seen = new Set<string>();

  const addPath = (path: string | undefined) => {
    const trimmed = path?.trim();
    if (!trimmed || seen.has(trimmed) || files.length >= MAX_MODIFIED_FILES) {
      return;
    }
    seen.add(trimmed);
    files.push(trimmed);
  };

  for (const turn of turns) {
    for (const toolCall of turn.toolCalls) {
      if (!isModificationToolCall(toolCall)) {
        continue;
      }
      if (toolCall.diff) {
        for (const diffPath of extractDiffPaths(toolCall.diff)) {
          addPath(diffPath);
        }
      }
      if (Array.isArray(toolCall.locations)) {
        for (const loc of toolCall.locations) {
          addPath(loc);
        }
      }
      if (isRecord(toolCall.input)) {
        for (const key of PATH_KEYS) {
          const val = toolCall.input[key];
          if (typeof val === "string") {
            addPath(val);
          }
        }
      }
    }
  }

  return files;
}

function compactTurnContent(content: string): string {
  const stripped = content
    .replace(/<loom_handoff>[\s\S]*?<\/loom_handoff>/g, "")
    .replace(/\r\n/g, "\n")
    .trim();
  if (!stripped) {
    return "(no text output)";
  }
  const singleLine = stripped.replace(/\n{2,}/g, "\n").replace(/\n/g, " | ");
  if (singleLine.length <= MAX_TURN_CHARS) {
    return singleLine;
  }
  return `${singleLine.slice(0, MAX_TURN_CHARS - 14)}... [truncated]`;
}

function formatTurnSummary(turn: Turn): string {
  const label =
    turn.role === "user"
      ? "[user]"
      : `[${turn.role} (${turn.agentId}/${turn.modelId})]`;
  const text = compactTurnContent(turn.content);
  const tools =
    turn.toolCalls.length > 0
      ? ` [tools: ${turn.toolCalls.map((tc) => `${tc.title} (${tc.status})`).join(", ")}]`
      : "";
  return `- ${label} ${text}${tools}`;
}

/**
 * Builds a compact `<loom_handoff>` preamble summarizing up to the last 10 turns and modified
 * files. When `isResume` is true, computes only the delta since `targetAgentId` last ran.
 */
export function buildHandoffPrompt(
  turns: Turn[],
  targetAgentId: string,
  isResume: boolean,
): string {
  if (turns.length === 0) {
    return "";
  }

  let relevantTurns = turns;
  if (isResume) {
    // Only match completed assistant turns for targetAgentId so an unanswered user prompt
    // (e.g. after a mid-turn crash) does not erase prior delta context from other agents.
    let lastTargetIdx = -1;
    for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      if (turn?.agentId === targetAgentId && turn.role === "assistant") {
        lastTargetIdx = i;
        break;
      }
    }
    relevantTurns = lastTargetIdx === -1 ? turns : turns.slice(lastTargetIdx + 1);
    if (relevantTurns.length === 0) {
      return "";
    }
  }

  const recentTurns = relevantTurns.slice(-MAX_HANDOFF_TURNS);
  const modifiedFiles = extractModifiedFiles(relevantTurns);

  const header = isResume
    ? `Delta summary for resuming agent '${targetAgentId}' (${recentTurns.length} turn${recentTurns.length === 1 ? "" : "s"} since it was last active):`
    : `Context handoff for agent '${targetAgentId}' (last ${recentTurns.length} of ${relevantTurns.length} turn${relevantTurns.length === 1 ? "" : "s"}):`;

  const lines: string[] = ["<loom_handoff>", header];
  if (modifiedFiles.length > 0) {
    lines.push(`Modified files: ${modifiedFiles.join(", ")}`);
  }
  lines.push("Recent turns:");
  for (const turn of recentTurns) {
    lines.push(formatTurnSummary(turn));
  }
  lines.push("</loom_handoff>");

  return lines.join("\n");
}

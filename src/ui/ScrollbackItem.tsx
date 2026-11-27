import { basename } from "node:path";
import { homedir } from "node:os";
import { Box, Text } from "ink";
import React from "react";
import type { ResolvedAgent } from "../agents/registry";
import type { Session, ToolCallRecord, ToolCallStatus, Turn } from "../types";
import { MarkdownView, sanitizeModelText } from "./markdown";
import { FX_THEME } from "./theme";

export type NoticeLevel = "info" | "success" | "warning" | "error";

export type ScrollbackEntry =
  | {
      id: string;
      kind: "banner";
      version: string;
      cwd: string;
      agents: ResolvedAgent[];
    }
  | {
      id: string;
      kind: "divider";
      label: string;
      detail?: string;
    }
  | {
      id: string;
      kind: "turn";
      turn: Turn;
    }
  | {
      id: string;
      kind: "tool_call";
      toolCall: ToolCallRecord;
    }
  | {
      id: string;
      kind: "diff";
      title: string;
      diff: string;
    }
  | {
      id: string;
      kind: "notice";
      level: NoticeLevel;
      text: string;
    };

const MAX_FAILED_OUTPUT_LINES = 3;

function formatFailedOutputLines(rawOutput?: string): string[] {
  if (!rawOutput) return [];
  const lines = sanitizeModelText(rawOutput)
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(
      (l) =>
        l.trim().length > 0 &&
        !/^(Created At|Completed At|Command exited with code|Command output):/i.test(l.trim()),
    );
  return lines.slice(0, MAX_FAILED_OUTPUT_LINES);
}

function toolOutcomeMark(status: ToolCallStatus): { mark: string; color: string } | null {
  switch (status) {
    case "completed":
      return { mark: "✓", color: FX_THEME.subtle };
    case "failed":
      return { mark: "✗", color: FX_THEME.error };
    case "in_progress":
    case "pending":
    default:
      return null;
  }
}

function noticeStyle(level: NoticeLevel): { glyph: string; color: string } {
  switch (level) {
    case "success":
      return { glyph: "✓", color: FX_THEME.subtle };
    case "warning":
      return { glyph: "!", color: FX_THEME.subtle };
    case "error":
      return { glyph: "✕", color: FX_THEME.error };
    case "info":
    default:
      return { glyph: "·", color: FX_THEME.muted };
  }
}

/**
 * Renders colorized unified diffs without bounding boxes so native terminal text selection works cleanly.
 */
export function DiffView({ diff }: { diff: string }): React.JSX.Element {
  const lines = diff.replace(/\n$/, "").split("\n");
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {lines.map((line, index) => {
        if (line.startsWith("+++") || line.startsWith("---")) {
          return (
            <Text key={index} bold color={FX_THEME.diffHeader}>
              {line}
            </Text>
          );
        }
        if (line.startsWith("@@")) {
          return (
            <Text key={index} color={FX_THEME.diffHunk}>
              {line}
            </Text>
          );
        }
        if (line.startsWith("+")) {
          return (
            <Text key={index} color={FX_THEME.diffAdded}>
              {line}
            </Text>
          );
        }
        if (line.startsWith("-")) {
          return (
            <Text key={index} color={FX_THEME.diffRemoved}>
              {line}
            </Text>
          );
        }
        return (
          <Text key={index} color={FX_THEME.muted}>
            {line}
          </Text>
        );
      })}
    </Box>
  );
}

function shouldShowLocations(title: string, locations?: string[]): boolean {
  if (!locations || locations.length === 0) return false;
  const lowerTitle = title.toLowerCase();
  return locations.some((loc) => {
    const base = loc.split("/").pop()?.toLowerCase() ?? loc.toLowerCase();
    return !lowerTitle.includes(base);
  });
}

function shortenPath(raw: string, maxLen = 48): string {
  const home = homedir();
  let p = raw.startsWith(home) ? `~${raw.slice(home.length)}` : raw;
  if (p.length <= maxLen) return p;
  const parts = p.split("/").filter(Boolean);
  if (parts.length <= 2) return p;
  const tail = parts.slice(-2).join("/");
  return `…/${tail}`;
}

function splitToolVerbAndTarget(toolCall: ToolCallRecord): { verb: string; target: string; isFile: boolean } {
  const raw = toolCall.title.trim();
  const isRunning = toolCall.status === "in_progress" || toolCall.status === "pending";
  const isFailed = toolCall.status === "failed";

  if (/^(File|Read|Reading)\s+/i.test(raw)) {
    const pathPart = raw.replace(/^(File|Read|Reading)\s+/i, "").trim();
    const verb =
      toolCall.kind === "edit"
        ? isRunning
          ? "Editing"
          : "Edited"
        : isRunning
          ? "Reading"
          : "Read";
    return { verb, target: basename(pathPart) || pathPart, isFile: true };
  }

  if (/^(Edit|Edited|Editing)\s+/i.test(raw)) {
    const pathPart = raw.replace(/^(Edit|Edited|Editing)\s+/i, "").trim();
    return {
      verb: isRunning ? "Editing" : "Edited",
      target: basename(pathPart) || pathPart,
      isFile: true,
    };
  }

  if (toolCall.kind === "execute") {
    const cmd = raw.replace(/^(Ran|Running|Exited(?:\s+\d+)?)\s+/i, "").trim();
    const verb = isFailed ? "Exited" : isRunning ? "Running" : "Ran";
    return { verb, target: cmd, isFile: false };
  }

  if (toolCall.kind === "search") {
    const q = raw.replace(/^(Matched|Searched|Searching)\s+/i, "").trim();
    return { verb: isRunning ? "Searching" : "Matched", target: q, isFile: false };
  }

  const shortened = raw.replace(/(?:~|\.\.?)\/[^\s]+|\/[^\s]+/g, (m) => shortenPath(m));
  return { verb: "", target: shortened, isFile: false };
}

function computeDiffStats(diff?: string): { added: number; removed: number } | null {
  if (!diff) return null;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  if (added === 0 && removed === 0) return null;
  return { added, removed };
}

function summarizeGroupTitle(toolCalls: ToolCallRecord[]): string {
  const counts = new Map<string, number>();
  for (const tc of toolCalls) {
    const k = tc.kind ?? "other";
    counts.set(k, (counts.get(k) ?? 0) + 1);
  }
  const anyRunning = toolCalls.some(
    (tc) => tc.status === "in_progress" || tc.status === "pending",
  );

  if (counts.size === 1) {
    const [only] = counts.keys();
    if (only === "edit") return anyRunning ? "Editing files" : "Edited files";
    if (only === "read") return anyRunning ? "Reading files" : "Read files";
    if (only === "execute") return anyRunning ? "Running commands" : "Ran commands";
    if (only === "search") return anyRunning ? "Searching" : "Searched";
  }

  const phrases: string[] = [];
  if (counts.has("edit")) phrases.push(anyRunning ? "editing files" : "edited files");
  if (counts.has("read")) phrases.push("read files");
  if (counts.has("execute")) phrases.push("ran commands");
  if (counts.has("search")) phrases.push("searched");

  if (phrases.length > 0 && phrases.length <= 3 && !counts.has("other")) {
    const first = phrases[0]!;
    const cap = first.charAt(0).toUpperCase() + first.slice(1);
    return [cap, ...phrases.slice(1)].join(", ");
  }

  return `${toolCalls.length} tool calls`;
}

function summarizeTurnFooter(toolCalls: ToolCallRecord[]): string | null {
  if (toolCalls.length === 0) return null;
  const reads = toolCalls.filter((tc) => tc.kind === "read").length;
  const edits = toolCalls.filter((tc) => tc.kind === "edit").length;
  const execs = toolCalls.filter((tc) => tc.kind === "execute").length;
  const parts: string[] = [];
  if (edits > 0) parts.push(`Edited ${edits} ${edits === 1 ? "file" : "files"}`);
  if (reads > 0) parts.push(`Explored ${reads} ${reads === 1 ? "file" : "files"}`);
  if (execs > 0) parts.push(`Ran ${execs} ${execs === 1 ? "command" : "commands"}`);
  if (parts.length === 0) {
    parts.push(`${toolCalls.length} tool ${toolCalls.length === 1 ? "call" : "calls"}`);
  }
  return parts.join(" · ");
}

function shortCommandLabel(title: string): string {
  const stripped = title.replace(/^(Ran|Running|Exited(?:\s+\d+)?)\s+/i, "").trim();
  const firstToken = stripped.split(/\s+/)[0] ?? stripped;
  return firstToken.length > 24 ? `${firstToken.slice(0, 21)}...` : firstToken;
}

function shortReadLabel(toolCall: ToolCallRecord): string {
  const raw = toolCall.title.replace(/^(File|Read|Reading)\s+/i, "").trim();
  return basename(raw) || raw;
}

interface CondensedRow {
  key: string;
  label: string;
  status: ToolCallStatus;
  toolCall?: ToolCallRecord;
}

function buildCondensedRows(toolCalls: ToolCallRecord[]): CondensedRow[] {
  const rows: CondensedRow[] = [];
  let i = 0;

  while (i < toolCalls.length) {
    const tc = toolCalls[i]!;
    const canCondenseKind =
      (tc.kind === "read" || tc.kind === "execute") && !tc.diff && !tc.output;

    if (canCondenseKind) {
      let j = i + 1;
      while (
        j < toolCalls.length &&
        toolCalls[j]!.kind === tc.kind &&
        !toolCalls[j]!.diff &&
        !toolCalls[j]!.output
      ) {
        j++;
      }
      const runLen = j - i;
      if (runLen >= 2) {
        const slice = toolCalls.slice(i, j);
        const anyFailed = slice.some((s) => s.status === "failed");
        const anyRunning = slice.some(
          (s) => s.status === "in_progress" || s.status === "pending",
        );
        const status: ToolCallStatus = anyFailed
          ? "failed"
          : anyRunning
            ? "in_progress"
            : "completed";
        const verb =
          tc.kind === "execute"
            ? anyRunning
              ? "Running"
              : "Ran"
            : anyRunning
              ? "Reading"
              : "Read";
        const names = slice
          .slice(0, 3)
          .map((s) => (tc.kind === "execute" ? shortCommandLabel(s.title) : shortReadLabel(s)));
        const extra = slice.length > 3 ? ` +${slice.length - 3} more` : "";
        rows.push({
          key: `condensed-${i}-${j}`,
          label: `${verb} ${names.join(", ")}${extra}`,
          status,
        });
        i = j;
        continue;
      }
    }

    rows.push({
      key: tc.id,
      label: (() => {
        const parts = splitToolVerbAndTarget(tc);
        return parts.verb ? `${parts.verb} ${parts.target}` : parts.target;
      })(),
      status: tc.status,
      toolCall: tc,
    });
    i++;
  }

  return rows;
}

/**
 * Renders a single `fx`-style tool-call row (`● <title> +N -M ✓/✗` or tree branch `├`/`└ <title>`)
 * with optional unified diff and bounded output.
 */
export function ToolCallView({
  toolCall,
  prefix = "●",
}: {
  toolCall: ToolCallRecord;
  prefix?: "●" | "├" | "└";
}): React.JSX.Element {
  const outcome = toolOutcomeMark(toolCall.status);
  // Match `fx`: completed/running tool calls stay 1-line (+ diff for edits);
  // only failed calls show a brief 1-3 line error snippet.
  const failedLines =
    toolCall.status === "failed" ? formatFailedOutputLines(toolCall.output) : [];

  const isTreeRow = prefix !== "●";
  const { verb, target, isFile } = splitToolVerbAndTarget(toolCall);
  const showLocs = !isFile && shouldShowLocations(toolCall.title, toolCall.locations);
  const diffStats = computeDiffStats(toolCall.diff);
  const showCheckmark =
    toolCall.status === "failed" ||
    (outcome !== null &&
      (isTreeRow || toolCall.kind === "execute" || toolCall.kind === "edit"));

  return (
    <Box flexDirection="column" marginBottom={0}>
      <Text wrap="truncate-end">
        <Text color={isTreeRow ? FX_THEME.divider : FX_THEME.bright}>{`${prefix} `}</Text>
        {verb ? <Text color={FX_THEME.muted}>{`${verb} `}</Text> : null}
        <Text color={FX_THEME.subtle} underline={isFile}>
          {target}
        </Text>
        {showLocs ? (
          <Text color={FX_THEME.muted}>
            {` ${toolCall.locations!.map((l) => shortenPath(l)).join(", ")}`}
          </Text>
        ) : null}
        {diffStats ? (
          <>
            {diffStats.added > 0 ? (
              <Text color={FX_THEME.diffAdded}>{` +${diffStats.added}`}</Text>
            ) : null}
            {diffStats.removed > 0 ? (
              <Text color={FX_THEME.diffRemoved}>{` -${diffStats.removed}`}</Text>
            ) : null}
          </>
        ) : null}
        {showCheckmark && outcome ? (
          <Text color={outcome.color} bold={toolCall.status === "failed"}>
            {` ${outcome.mark}`}
          </Text>
        ) : null}
      </Text>
      {toolCall.diff ? <DiffView diff={toolCall.diff} /> : null}
      {failedLines.length > 0 ? (
        <Box flexDirection="column" paddingLeft={2}>
          {failedLines.map((line, idx) => (
            <Text key={idx} color={FX_THEME.muted} wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * Renders 1 or more tool calls in `fx`'s grouped `●` / `├` / `└` tree format
 * with condensed runs for consecutive read/execute calls.
 */
export function ToolCallGroupView({
  toolCalls,
}: {
  toolCalls: ToolCallRecord[];
}): React.JSX.Element | null {
  if (toolCalls.length === 0) {
    return null;
  }
  if (toolCalls.length === 1) {
    return <ToolCallView toolCall={toolCalls[0]!} prefix="●" />;
  }

  const failedCount = toolCalls.filter((tc) => tc.status === "failed").length;
  const allCompleted = toolCalls.every((tc) => tc.status === "completed");
  const summaryTitle = summarizeGroupTitle(toolCalls);
  const rows = buildCondensedRows(toolCalls);

  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color={FX_THEME.subtle}>● </Text>
        <Text bold color={FX_THEME.bright}>
          {summaryTitle}
        </Text>
        {allCompleted ? <Text color={FX_THEME.subtle}> ✓</Text> : null}
        {failedCount > 0 ? (
          <Text color={FX_THEME.error}> · {failedCount} failed</Text>
        ) : null}
      </Box>
      {rows.map((row, idx) => {
        const prefix = idx === rows.length - 1 ? "└" : "├";
        if (row.toolCall) {
          return <ToolCallView key={row.key} toolCall={row.toolCall} prefix={prefix} />;
        }
        const outcome = toolOutcomeMark(row.status);
        return (
          <Text key={row.key} wrap="truncate-end">
            <Text color={FX_THEME.divider}>{`${prefix} `}</Text>
            <Text color={FX_THEME.subtle}>{row.label}</Text>
            {outcome ? (
              <Text color={outcome.color} bold={row.status === "failed"}>
                {` ${outcome.mark}`}
              </Text>
            ) : null}
          </Text>
        );
      })}
    </Box>
  );
}

/**
 * Formats a session-switch divider label for scrollback replay.
 */
export function formatSessionDividerLabel(session: Session, index: number): string {
  const wt = session.worktreeBranch ? ` [wt:${session.worktreeBranch}]` : "";
  return `#${index + 1} ${session.title} · ${session.activeAgentId}/${session.activeModelId}${wt}`;
}

/**
 * Renders a single immutable scrollback item inside Ink's `<Static>` log using `fx` styling.
 */
export function ScrollbackItem({ item }: { item: ScrollbackEntry }): React.JSX.Element {
  switch (item.kind) {
    case "banner": {
      return (
        <Box flexDirection="row" marginBottom={1}>
          <Text bold color={FX_THEME.bright}>
            loom
          </Text>
          <Text color={FX_THEME.muted}> v{item.version} · Run /help for commands</Text>
        </Box>
      );
    }

    case "divider": {
      return (
        <Box flexDirection="row" marginTop={1} marginBottom={1} gap={1}>
          <Text color={FX_THEME.divider}>──</Text>
          <Text bold color={FX_THEME.subtle}>
            {item.label}
          </Text>
          {item.detail ? <Text color={FX_THEME.muted}>{item.detail}</Text> : null}
          <Text color={FX_THEME.divider}>────────────</Text>
        </Box>
      );
    }

    case "turn": {
      const { turn } = item;
      if (turn.role === "user") {
        const lines = turn.content.split("\n");
        return (
          <Box flexDirection="column" marginBottom={1}>
            {lines.map((line, idx) => (
              <Box key={idx} flexDirection="row">
                <Text color={FX_THEME.bright}>┃ </Text>
                <Text bold color={FX_THEME.bright}>
                  {line}
                </Text>
              </Box>
            ))}
          </Box>
        );
      }

      if (turn.role === "system") {
        return (
          <Box paddingLeft={2} marginBottom={1}>
            <Text color={FX_THEME.muted}>{turn.content}</Text>
          </Box>
        );
      }

      const turnFooter = summarizeTurnFooter(turn.toolCalls);
      return (
        <Box flexDirection="column" marginBottom={1}>
          {turn.toolCalls.length > 0 ? (
            <Box flexDirection="column" marginBottom={turn.content ? 1 : 0}>
              <ToolCallGroupView toolCalls={turn.toolCalls} />
            </Box>
          ) : null}
          {turn.content ? <MarkdownView content={turn.content} /> : null}
          {turnFooter ? (
            <Box marginTop={turn.content ? 1 : 0}>
              <Text color={FX_THEME.muted}>{turnFooter}</Text>
            </Box>
          ) : null}
        </Box>
      );
    }

    case "tool_call":
      return (
        <Box flexDirection="column" marginBottom={1}>
          <ToolCallView toolCall={item.toolCall} />
        </Box>
      );

    case "diff":
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text bold color={FX_THEME.bright}>
              diff
            </Text>
            <Text color={FX_THEME.muted}>·</Text>
            <Text bold color={FX_THEME.subtle}>
              {item.title}
            </Text>
          </Box>
          <DiffView diff={item.diff} />
        </Box>
      );

    case "notice": {
      const { glyph, color } = noticeStyle(item.level);
      const lines = item.text.split("\n");
      const textColor = item.level === "error" ? FX_THEME.error : FX_THEME.subtle;
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text color={color} bold={item.level === "error"}>
              {glyph}
            </Text>
            <Text color={textColor}>{lines[0] ?? ""}</Text>
          </Box>
          {lines.slice(1).map((line, idx) => (
            <Box key={idx} paddingLeft={2}>
              <Text color={textColor}>{line}</Text>
            </Box>
          ))}
        </Box>
      );
    }
  }
}

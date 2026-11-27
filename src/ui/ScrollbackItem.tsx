import { Box, Text } from "ink";
import React from "react";
import type { ResolvedAgent } from "../agents/registry";
import type { Session, ToolCallRecord, ToolCallStatus, Turn } from "../types";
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

const MAX_OUTPUT_LINES = 24;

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

/**
 * Renders a single `fx`-style tool-call row (`● <title> ✓/✗` or tree branch `├`/`└ <title>`)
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
  const outputLines = toolCall.output ? toolCall.output.replace(/\n$/, "").split("\n") : [];
  const truncatedCount =
    outputLines.length > MAX_OUTPUT_LINES ? outputLines.length - MAX_OUTPUT_LINES : 0;
  const visibleOutput =
    truncatedCount > 0 ? outputLines.slice(0, MAX_OUTPUT_LINES) : outputLines;

  const isTreeRow = prefix !== "●";
  const showLocs = shouldShowLocations(toolCall.title, toolCall.locations);

  return (
    <Box flexDirection="column" marginBottom={0}>
      <Text wrap="truncate-end">
        <Text color={isTreeRow ? FX_THEME.divider : FX_THEME.subtle}>{`${prefix} `}</Text>
        <Text bold={!isTreeRow} color={isTreeRow ? FX_THEME.subtle : FX_THEME.bright}>
          {toolCall.title}
        </Text>
        {showLocs ? (
          <Text color={FX_THEME.muted}>{` ${toolCall.locations!.join(", ")}`}</Text>
        ) : null}
        {outcome ? (
          <Text color={outcome.color} bold={toolCall.status === "failed"}>
            {` ${outcome.mark}`}
          </Text>
        ) : null}
      </Text>
      {toolCall.diff ? <DiffView diff={toolCall.diff} /> : null}
      {visibleOutput.length > 0 ? (
        <Box flexDirection="column" paddingLeft={2}>
          {visibleOutput.map((line, idx) => (
            <Text key={idx} color={FX_THEME.muted}>
              {line}
            </Text>
          ))}
          {truncatedCount > 0 ? (
            <Text color={FX_THEME.muted} italic>
              … (+{truncatedCount} more lines)
            </Text>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * Renders 1 or more tool calls in `fx`'s grouped `●` / `├` / `└` tree format.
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

  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text color={FX_THEME.subtle}>● </Text>
        <Text bold color={FX_THEME.bright}>
          {toolCalls.length} tool calls
        </Text>
        {allCompleted ? <Text color={FX_THEME.subtle}> ✓</Text> : null}
        {failedCount > 0 ? (
          <Text color={FX_THEME.error}> · {failedCount} failed</Text>
        ) : null}
      </Box>
      {toolCalls.map((tc, idx) => (
        <ToolCallView
          key={tc.id}
          toolCall={tc}
          prefix={idx === toolCalls.length - 1 ? "└" : "├"}
        />
      ))}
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

      const contentLines = turn.content ? turn.content.split("\n") : [];
      return (
        <Box flexDirection="column" marginBottom={1}>
          <ToolCallGroupView toolCalls={turn.toolCalls} />
          {contentLines.length > 0 ? (
            <Box flexDirection="column">
              {contentLines.map((line, idx) => (
                <Text key={idx} color={FX_THEME.text}>
                  {line}
                </Text>
              ))}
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

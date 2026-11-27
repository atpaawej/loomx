import { Box, Text } from "ink";
import React from "react";
import type { ResolvedAgent } from "../agents/registry";
import type { Session, ToolCallRecord, ToolCallStatus, Turn } from "../types";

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

function toolStatusGlyph(status: ToolCallStatus): { glyph: string; color: string } {
  switch (status) {
    case "completed":
      return { glyph: "✓", color: "green" };
    case "failed":
      return { glyph: "✕", color: "red" };
    case "in_progress":
    case "pending":
    default:
      return { glyph: "▸", color: "yellow" };
  }
}

function noticeStyle(level: NoticeLevel): { glyph: string; color: string } {
  switch (level) {
    case "success":
      return { glyph: "✓", color: "green" };
    case "warning":
      return { glyph: "!", color: "yellow" };
    case "error":
      return { glyph: "✕", color: "red" };
    case "info":
    default:
      return { glyph: "·", color: "cyan" };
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
            <Text key={index} bold color="yellow">
              {line}
            </Text>
          );
        }
        if (line.startsWith("@@")) {
          return (
            <Text key={index} color="cyan">
              {line}
            </Text>
          );
        }
        if (line.startsWith("+")) {
          return (
            <Text key={index} color="green">
              {line}
            </Text>
          );
        }
        if (line.startsWith("-")) {
          return (
            <Text key={index} color="red">
              {line}
            </Text>
          );
        }
        if (line.startsWith("diff --git") || line.startsWith("index ")) {
          return (
            <Text key={index} dimColor>
              {line}
            </Text>
          );
        }
        return (
          <Text key={index} dimColor>
            {line}
          </Text>
        );
      })}
    </Box>
  );
}

/**
 * Renders a concise tool-call card including status, locations, unified diff, and bounded output.
 */
export function ToolCallView({ toolCall }: { toolCall: ToolCallRecord }): React.JSX.Element {
  const { glyph, color } = toolStatusGlyph(toolCall.status);
  const outputLines = toolCall.output ? toolCall.output.replace(/\n$/, "").split("\n") : [];
  const truncatedCount =
    outputLines.length > MAX_OUTPUT_LINES ? outputLines.length - MAX_OUTPUT_LINES : 0;
  const visibleOutput =
    truncatedCount > 0 ? outputLines.slice(0, MAX_OUTPUT_LINES) : outputLines;

  return (
    <Box flexDirection="column" paddingLeft={2} marginBottom={0}>
      <Box flexDirection="row" gap={1}>
        <Text color={color} bold>
          {glyph}
        </Text>
        <Text bold>{toolCall.title}</Text>
        {toolCall.kind ? <Text dimColor>[{toolCall.kind}]</Text> : null}
        {toolCall.locations && toolCall.locations.length > 0 ? (
          <Text dimColor>({toolCall.locations.join(", ")})</Text>
        ) : null}
      </Box>
      {toolCall.diff ? <DiffView diff={toolCall.diff} /> : null}
      {visibleOutput.length > 0 ? (
        <Box flexDirection="column" paddingLeft={2}>
          {visibleOutput.map((line, idx) => (
            <Text key={idx} dimColor>
              {line}
            </Text>
          ))}
          {truncatedCount > 0 ? (
            <Text dimColor italic>
              … (+{truncatedCount} more lines)
            </Text>
          ) : null}
        </Box>
      ) : null}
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
 * Renders a single immutable scrollback item inside Ink's `<Static>` log.
 */
export function ScrollbackItem({ item }: { item: ScrollbackEntry }): React.JSX.Element {
  switch (item.kind) {
    case "banner": {
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text bold color="cyan">
              loom
            </Text>
            <Text dimColor>v{item.version}</Text>
            <Text dimColor>·</Text>
            <Text>{item.cwd}</Text>
          </Box>
          <Box flexDirection="row" flexWrap="wrap" gap={1}>
            <Text dimColor>agents:</Text>
            {item.agents.map((agent, idx) => (
              <React.Fragment key={agent.id}>
                {idx > 0 ? <Text dimColor>·</Text> : null}
                <Text color={agent.available ? "green" : "gray"} dimColor={!agent.available}>
                  {agent.id} {agent.available ? "✓" : "✕"}
                </Text>
              </React.Fragment>
            ))}
          </Box>
          <Text dimColor>
            Enter send · Ctrl+J newline · Ctrl+N/P switch session · /help commands
          </Text>
        </Box>
      );
    }

    case "divider": {
      return (
        <Box flexDirection="row" marginTop={1} marginBottom={1} gap={1}>
          <Text dimColor>──</Text>
          <Text bold color="cyan">
            {item.label}
          </Text>
          {item.detail ? <Text dimColor>{item.detail}</Text> : null}
          <Text dimColor>────────────</Text>
        </Box>
      );
    }

    case "turn": {
      const { turn } = item;
      if (turn.role === "user") {
        const lines = turn.content.split("\n");
        return (
          <Box flexDirection="column" marginBottom={1}>
            <Box flexDirection="row" gap={1}>
              <Text bold color="green">
                ❯
              </Text>
              <Text bold>{lines[0] ?? ""}</Text>
              <Text dimColor>
                [{turn.agentId}/{turn.modelId}]
              </Text>
            </Box>
            {lines.slice(1).map((line, idx) => (
              <Box key={idx} paddingLeft={2}>
                <Text>{line}</Text>
              </Box>
            ))}
          </Box>
        );
      }

      if (turn.role === "system") {
        return (
          <Box paddingLeft={2} marginBottom={1}>
            <Text dimColor>{turn.content}</Text>
          </Box>
        );
      }

      const contentLines = turn.content ? turn.content.split("\n") : [];
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text bold color="cyan">
              ◆
            </Text>
            <Text bold color="cyan">
              {turn.agentId}/{turn.modelId}
            </Text>
          </Box>
          {turn.toolCalls.map((toolCall) => (
            <ToolCallView key={toolCall.id} toolCall={toolCall} />
          ))}
          {contentLines.length > 0 ? (
            <Box flexDirection="column" paddingLeft={2}>
              {contentLines.map((line, idx) => (
                <Text key={idx}>{line}</Text>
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
            <Text bold color="cyan">
              diff
            </Text>
            <Text dimColor>·</Text>
            <Text bold>{item.title}</Text>
          </Box>
          <DiffView diff={item.diff} />
        </Box>
      );

    case "notice": {
      const { glyph, color } = noticeStyle(item.level);
      const lines = item.text.split("\n");
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text color={color} bold>
              {glyph}
            </Text>
            <Text color={item.level === "error" ? "red" : undefined}>{lines[0] ?? ""}</Text>
          </Box>
          {lines.slice(1).map((line, idx) => (
            <Box key={idx} paddingLeft={2}>
              <Text color={item.level === "error" ? "red" : undefined}>{line}</Text>
            </Box>
          ))}
        </Box>
      );
    }
  }
}

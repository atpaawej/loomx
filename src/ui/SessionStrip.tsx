import { Box, Text, useWindowSize } from "ink";
import React from "react";
import type { Session, SessionStatus } from "../types";

export interface SessionStripProps {
  sessions: Session[];
  activeSessionId: string;
  maxWidth?: number;
}

interface StatusPresentation {
  symbol: string;
  label: string;
  color: string;
}

function statusPresentation(status: SessionStatus): StatusPresentation {
  switch (status) {
    case "running":
      return { symbol: "◐", label: "running", color: "yellow" };
    case "needs-approval":
      return { symbol: "!", label: "approval", color: "magenta" };
    case "error":
      return { symbol: "✕", label: "error", color: "red" };
    case "idle":
    default:
      return { symbol: "●", label: "idle", color: "green" };
  }
}

interface FormattedSessionItem {
  id: string;
  sessionNumber: number;
  active: boolean;
  status: SessionStatus;
  presentation: StatusPresentation;
  prefix: string;
  agentModel: string;
  statusText: string;
  wtBadge: string;
  fullText: string;
}

function buildItems(
  sessions: Session[],
  activeSessionId: string,
  compactInactiveModels: boolean,
): FormattedSessionItem[] {
  return sessions.map((session, idx) => {
    const active = session.id === activeSessionId;
    const presentation = statusPresentation(session.status);
    const prefix = active ? "▸ " : "";
    const agentModel =
      active || !compactInactiveModels
        ? `${session.activeAgentId}/${session.activeModelId}`
        : session.activeAgentId;
    const statusText = `(${presentation.label})`;
    const wtBadge = session.worktreePath ? " [wt]" : "";
    const sessionNumber = idx + 1;
    const fullText = `${prefix}${presentation.symbol} #${sessionNumber} ${agentModel} ${statusText}${wtBadge}`;
    return {
      id: session.id,
      sessionNumber,
      active,
      status: session.status,
      presentation,
      prefix,
      agentModel,
      statusText,
      wtBadge,
      fullText,
    };
  });
}

function totalWidth(items: FormattedSessionItem[]): number {
  if (items.length === 0) return 0;
  const sepWidth = (items.length - 1) * 3; // " · "
  return items.reduce((sum, item) => sum + item.fullText.length, 0) + sepWidth;
}

function selectVisibleItems(
  items: FormattedSessionItem[],
  width: number,
): { visible: FormattedSessionItem[]; hiddenCount: number } {
  if (totalWidth(items) <= width || items.length <= 1) {
    return { visible: items, hiddenCount: 0 };
  }

  // Keep the active session and any urgent (approval/error) sessions visible first.
  const activeIdx = Math.max(
    0,
    items.findIndex((item) => item.active),
  );
  const priorityIndices = [activeIdx];
  for (let i = 0; i < items.length; i++) {
    if (i !== activeIdx && (items[i]!.status === "needs-approval" || items[i]!.status === "error")) {
      priorityIndices.push(i);
    }
  }
  for (let i = 0; i < items.length; i++) {
    if (!priorityIndices.includes(i)) {
      priorityIndices.push(i);
    }
  }

  const chosen = new Set<number>([activeIdx]);
  let usedWidth = items[activeIdx]!.fullText.length;

  for (const idx of priorityIndices) {
    if (chosen.has(idx)) continue;
    const nextWidth = usedWidth + 3 + items[idx]!.fullText.length;
    const remainingAfter = items.length - (chosen.size + 1);
    const suffixReserve = remainingAfter > 0 ? 7 : 0; // " · +99"
    if (nextWidth + suffixReserve <= width) {
      chosen.add(idx);
      usedWidth = nextWidth;
    }
  }

  const visible = items.filter((_, idx) => chosen.has(idx));
  return {
    visible,
    hiddenCount: items.length - visible.length,
  };
}

/**
 * Single-line status strip displaying concurrent sessions, active agent/model,
 * live status (`● idle`, `◐ running`, `! approval`, `✕ error`), and worktree badges.
 */
export function SessionStrip({
  sessions,
  activeSessionId,
  maxWidth,
}: SessionStripProps): React.JSX.Element {
  const { columns } = useWindowSize();
  const width = maxWidth ?? columns;

  if (sessions.length === 0) {
    return (
      <Box width="100%">
        <Text dimColor wrap="truncate-end">
          no active sessions
        </Text>
      </Box>
    );
  }

  let items = buildItems(sessions, activeSessionId, false);
  if (totalWidth(items) > width) {
    items = buildItems(sessions, activeSessionId, true);
  }
  const { visible, hiddenCount } = selectVisibleItems(items, width);

  return (
    <Box width="100%" flexDirection="row">
      <Text wrap="truncate-end">
        {visible.map((item, idx) => {
          const highlightStatus =
            item.status === "needs-approval" || item.status === "error" || item.status === "running";
          return (
            <React.Fragment key={item.id}>
              {idx > 0 ? <Text dimColor> · </Text> : null}
              {item.prefix ? (
                <Text color="cyan" bold>
                  {item.prefix}
                </Text>
              ) : null}
              <Text color={item.presentation.color} bold={item.active || highlightStatus}>
                {item.presentation.symbol}
              </Text>
              <Text bold={item.active} dimColor={!item.active && !highlightStatus}>
                {" "}
                #{item.sessionNumber} {item.agentModel}{" "}
              </Text>
              <Text
                color={highlightStatus ? item.presentation.color : undefined}
                bold={item.active || highlightStatus}
                dimColor={!item.active && !highlightStatus}
              >
                {item.statusText}
              </Text>
              {item.wtBadge ? (
                <Text color="cyan" dimColor={!item.active}>
                  {item.wtBadge}
                </Text>
              ) : null}
            </React.Fragment>
          );
        })}
        {hiddenCount > 0 ? <Text dimColor> · +{hiddenCount}</Text> : null}
      </Text>
    </Box>
  );
}

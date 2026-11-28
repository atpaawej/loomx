import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize } from "ink";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AgentRegistry, ResolvedAgent } from "../agents/registry";
import type { SessionChangeEvent, SessionService } from "../sessions/service";
import type {
  AvailableModelInfo,
  ExecutionMode,
  PermissionDecision,
  PermissionRequest,
  Session,
  ToolCallRecord,
} from "../types";
import type { WorktreeManager } from "../workspace/worktree";
import { Composer, type ComposerHandle } from "./Composer";
import { PermissionPrompt, type PermissionPromptHandle } from "./PermissionPrompt";
import {
  formatSessionDividerLabel,
  ScrollbackItem,
  ThoughtTailView,
  ToolCallGroupView,
  type NoticeLevel,
  type ScrollbackEntry,
} from "./ScrollbackItem";
import { MarkdownView } from "./markdown";
import {
  parseSlashCommand,
  SLASH_COMMANDS,
  type SlashCommandCategory,
} from "./commands";
import { FX_THEME, HorizontalRule, PanelHeader } from "./theme";

export interface AppProps {
  service: SessionService;
  registry: AgentRegistry;
  worktreeManager: WorktreeManager;
  cwd: string;
  initialSessionId?: string;
  initialPicker?: "sessions";
  initialWarnings?: string[];
  version?: string;
}

type LiveSegment =
  | { type: "thought"; text: string }
  | { type: "text"; text: string }
  | { type: "tools"; toolCalls: ToolCallRecord[] };

interface LiveStreamState {
  segments: LiveSegment[];
}

type PickerState =
  | {
      kind: "model";
      agents: ResolvedAgent[];
      activeAgentIndex: number;
      modelsByAgent: Record<string, AvailableModelInfo[]>;
      loadingAgents: Record<string, boolean>;
      currentAgentId: string;
      currentModelId: string;
      selectedIndex: number;
    }
  | {
      kind: "sessions";
      sessions: Session[];
      activeSessionId: string;
      cwd: string;
      scope: "repo" | "all";
      selectedIndex: number;
      renaming?: {
        sessionId: string;
        draft: string;
        closeOnFinish?: boolean;
      };
      confirmDeleteSessionId?: string;
    }
  | {
      kind: "mode";
      modes: ExecutionMode[];
      currentMode: ExecutionMode;
      selectedIndex: number;
    }
  | {
      kind: "help";
      categories: readonly ("All" | SlashCommandCategory)[];
      activeCategoryIndex: number;
      selectedIndex: number;
    }
  | {
      kind: "worktree";
      actions: Array<{
        id: "status" | "diff" | "merge" | "remove" | "create";
        label: string;
        description: string;
      }>;
      selectedIndex: number;
    };

const HELP_CATEGORIES: readonly ("All" | SlashCommandCategory)[] = [
  "All",
  "General",
  "Session",
  "Model",
  "Workspace",
];

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const EXECUTION_MODES: ExecutionMode[] = ["ask", "accept-edits", "auto", "plan"];
const REPLAY_TURN_LIMIT = 20;

function ShimmerActivity({
  active,
  phase,
  needsApproval,
  agentLabel,
}: {
  active: boolean;
  phase: "thinking" | "working" | "responding";
  needsApproval: boolean;
  agentLabel: string;
}): React.JSX.Element {
  const startRef = useRef<number>(Date.now());
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!active) return;
    startRef.current = Date.now();
    setTick(0);
    const timer = setInterval(() => {
      setTick((prev) => prev + 1);
    }, 500);
    return () => clearInterval(timer);
  }, [active]);

  if (needsApproval) {
    return (
      <Text wrap="truncate-end">
        <Text color={FX_THEME.bright} bold>
          !{" "}
        </Text>
        <Text color={FX_THEME.subtle}>Waiting for approval</Text>
        <Text color={FX_THEME.muted}>{` · ${agentLabel}`}</Text>
      </Text>
    );
  }

  const elapsedSec = Math.floor((Date.now() - startRef.current) / 1000);
  const verb =
    phase === "thinking" ? "Thinking" : phase === "responding" ? "Responding" : "Working";
  const bulletVisible = tick % 2 === 0;

  return (
    <Text wrap="truncate-end">
      <Text color={FX_THEME.subtle}>{bulletVisible ? "• " : "  "}</Text>
      <Text color={FX_THEME.subtle}>{`${verb} (${elapsedSec}s)`}</Text>
      <Text color={FX_THEME.muted}>{` · ${agentLabel}`}</Text>
    </Text>
  );
}

function mergeSessionsStable(
  fetched: Session[],
  knownOrder: string[],
): { ordered: Session[]; nextOrder: string[] } {
  const byId = new Map(fetched.map((s) => [s.id, s]));
  const ordered: Session[] = [];
  const seen = new Set<string>();

  for (const id of knownOrder) {
    const sess = byId.get(id);
    if (sess) {
      ordered.push(sess);
      seen.add(id);
    }
  }

  // `listSessions()` returns `updated_at DESC, rowid DESC`; reverse unseen items
  // and sort by `createdAt ASC` so equal-millisecond creations preserve creation order.
  const unseen = [...fetched]
    .reverse()
    .filter((s) => !seen.has(s.id))
    .sort((a, b) => a.createdAt - b.createdAt);

  for (const sess of unseen) {
    ordered.push(sess);
    seen.add(sess.id);
  }

  return {
    ordered,
    nextOrder: ordered.map((s) => s.id),
  };
}

function upsertToolCall(list: ToolCallRecord[], incoming: ToolCallRecord): ToolCallRecord[] {
  const idx = list.findIndex((item) => item.id === incoming.id);
  if (idx === -1) {
    return [...list, { ...incoming }];
  }
  const next = [...list];
  next[idx] = { ...incoming };
  return next;
}

function patchToolCall(
  list: ToolCallRecord[],
  update: {
    toolCallId: string;
    status?: ToolCallRecord["status"];
    title?: string;
    name?: string;
    kind?: string;
    input?: unknown;
    output?: string;
    diff?: string;
    locations?: string[];
  },
): ToolCallRecord[] {
  const idx = list.findIndex((item) => item.id === update.toolCallId);
  if (idx === -1) {
    return [
      ...list,
      {
        id: update.toolCallId,
        title: update.title ?? update.toolCallId,
        name: update.name,
        kind: update.kind,
        status: update.status ?? "in_progress",
        input: update.input,
        output: update.output,
        diff: update.diff,
        locations: update.locations,
      },
    ];
  }
  const prev = list[idx]!;
  const next = [...list];
  next[idx] = {
    ...prev,
    status: update.status ?? prev.status,
    title: update.title ?? prev.title,
    name: update.name ?? prev.name,
    kind: update.kind ?? prev.kind,
    input: update.input !== undefined ? update.input : prev.input,
    output: update.output ?? prev.output,
    diff: update.diff ?? prev.diff,
    locations: update.locations ?? prev.locations,
  };
  return next;
}

function appendLiveTextSegment(
  segments: LiveSegment[],
  kind: "thought" | "text",
  delta: string,
): LiveSegment[] {
  if (!delta) return segments;
  const last = segments[segments.length - 1];
  if (last && last.type === kind) {
    const next = [...segments];
    next[next.length - 1] = { type: kind, text: last.text + delta };
    return next;
  }
  return [...segments, { type: kind, text: delta }];
}

function upsertLiveToolSegment(
  segments: LiveSegment[],
  incoming: ToolCallRecord,
): LiveSegment[] {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.type === "tools" && seg.toolCalls.some((tc) => tc.id === incoming.id)) {
      const next = [...segments];
      next[i] = { type: "tools", toolCalls: upsertToolCall(seg.toolCalls, incoming) };
      return next;
    }
  }
  const last = segments[segments.length - 1];
  if (last && last.type === "tools") {
    const next = [...segments];
    next[next.length - 1] = { type: "tools", toolCalls: upsertToolCall(last.toolCalls, incoming) };
    return next;
  }
  return [...segments, { type: "tools", toolCalls: [{ ...incoming }] }];
}

function patchLiveToolSegment(
  segments: LiveSegment[],
  update: Parameters<typeof patchToolCall>[1],
): LiveSegment[] {
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    if (seg.type === "tools" && seg.toolCalls.some((tc) => tc.id === update.toolCallId)) {
      const next = [...segments];
      next[i] = { type: "tools", toolCalls: patchToolCall(seg.toolCalls, update) };
      return next;
    }
  }
  const last = segments[segments.length - 1];
  if (last && last.type === "tools") {
    const next = [...segments];
    next[next.length - 1] = { type: "tools", toolCalls: patchToolCall(last.toolCalls, update) };
    return next;
  }
  return [...segments, { type: "tools", toolCalls: patchToolCall([], update) }];
}

const LiveTurnView = React.memo(function LiveTurnView({
  segments,
  isActiveBusy,
  needsApproval,
  agentLabel,
  terminalRows,
  terminalColumns,
}: {
  segments: LiveSegment[];
  isActiveBusy: boolean;
  needsApproval: boolean;
  agentLabel: string;
  terminalRows: number;
  terminalColumns: number;
}): React.JSX.Element {
  const gutter = terminalColumns >= 20 ? 2 : 0;
  const wrapWidth = Math.max(20, terminalColumns - gutter - 2);
  const totalBudget = Math.max(2, terminalRows - 8);

  // Determine active phase from the tail segment.
  const lastSeg = segments[segments.length - 1];
  const phase: "thinking" | "working" | "responding" =
    lastSeg?.type === "thought"
      ? "thinking"
      : lastSeg?.type === "text" && lastSeg.text.trim().length > 0
        ? "responding"
        : "working";

  // Allocate visual row budget from newest segment upward so the dynamic Ink
  // region never exceeds `terminalRows` and corrupts scrollback.
  let remainingBudget = totalBudget;
  const rendered: React.ReactNode[] = [];
  let omittedCount = 0;

  for (let i = segments.length - 1; i >= 0; i--) {
    const seg = segments[i]!;
    const isLatest = i === segments.length - 1;
    const marginBottom = isLatest ? (isActiveBusy ? 1 : 0) : 1;

    if (seg.type === "thought") {
      const needed = isLatest ? Math.min(4, Math.max(2, remainingBudget)) : 1;
      if (remainingBudget < 1) {
        omittedCount++;
        continue;
      }
      remainingBudget -= needed + marginBottom;
      rendered.unshift(
        <Box key={`thought-${i}`} flexDirection="column" marginBottom={marginBottom}>
          <ThoughtTailView thought={seg.text} active={isLatest} maxLines={Math.max(1, needed - 1)} />
        </Box>,
      );
      continue;
    }

    if (seg.type === "tools") {
      const maxRows = isLatest ? 4 : 3;
      const maxDiffLines = isLatest && remainingBudget >= 10 ? 6 : 0;
      const diffCount =
        maxDiffLines > 0
          ? seg.toolCalls.reduce(
              (sum, tc) =>
                sum + (tc.diff ? Math.min(maxDiffLines + 1, tc.diff.split("\n").length) : 0),
              0,
            )
          : 0;
      const estRows =
        (seg.toolCalls.length === 1 ? 1 : Math.min(seg.toolCalls.length, maxRows) + 1) + diffCount;
      if (remainingBudget < 2 && !isLatest) {
        omittedCount++;
        continue;
      }
      remainingBudget = Math.max(0, remainingBudget - estRows - marginBottom);
      rendered.unshift(
        <Box key={`tools-${i}`} flexDirection="column" marginBottom={marginBottom}>
          <ToolCallGroupView
            toolCalls={seg.toolCalls}
            maxRows={maxRows}
            maxDiffLines={maxDiffLines}
          />
        </Box>,
      );
      continue;
    }

    // seg.type === "text"
    const allLines = seg.text.split("\n");
    if (remainingBudget < 1) {
      omittedCount++;
      continue;
    }
    let usedVisualRows = 0;
    let startIdx = allLines.length;
    for (let j = allLines.length - 1; j >= 0; j--) {
      const lineRows = Math.max(1, Math.ceil((allLines[j]?.length ?? 0) / wrapWidth));
      if (usedVisualRows + lineRows > remainingBudget && startIdx < allLines.length) {
        break;
      }
      usedVisualRows += lineRows;
      startIdx = j;
    }
    const hiddenLines = startIdx;
    const visibleLines = hiddenLines > 0 ? allLines.slice(startIdx) : allLines;
    remainingBudget = Math.max(0, remainingBudget - usedVisualRows - marginBottom);
    rendered.unshift(
      <Box key={`text-${i}`} flexDirection="column" marginBottom={marginBottom}>
        {hiddenLines > 0 ? (
          <Text color={FX_THEME.muted}>{`… (${hiddenLines} lines above)`}</Text>
        ) : null}
        <MarkdownView content={visibleLines.join("\n")} wrap="truncate-end" />
      </Box>,
    );
  }

  return (
    <Box flexDirection="column" marginBottom={1}>
      {omittedCount > 0 ? (
        <Text color={FX_THEME.muted}>{`… (${omittedCount} earlier ${omittedCount === 1 ? "step" : "steps"})`}</Text>
      ) : null}
      {rendered}
      <ShimmerActivity
        active={isActiveBusy}
        phase={phase}
        needsApproval={needsApproval}
        agentLabel={agentLabel}
      />
    </Box>
  );
});

function filterSessionsByScope(
  sessions: Session[],
  scope: "repo" | "all",
  cwd: string,
): Session[] {
  if (scope === "all") {
    return sessions;
  }
  return sessions.filter((s) => s.cwd === cwd);
}

function formatRelativeTime(timestamp: number): string {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSec < 60) return "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  const diffDays = Math.floor(diffHr / 24);
  return `${diffDays}d ago`;
}

function InlinePicker({
  picker,
}: {
  picker: PickerState;
}): React.JSX.Element {
  const { columns, rows: terminalRows } = useWindowSize();
  const terminalWidth = Math.max(40, columns ?? 80);
  const maxVisibleRows = Math.max(4, Math.min(12, (terminalRows ?? 24) - 10));

  let title = "";
  let tabs: string[] = ["All"];
  let rows: Array<{ key: string; label: string; meta?: string; unavailable?: boolean }> = [];
  let modelLoading = false;

  switch (picker.kind) {
    case "model": {
      const activeAgent = picker.agents[picker.activeAgentIndex];
      const activeModels = activeAgent ? (picker.modelsByAgent[activeAgent.id] ?? []) : [];
      modelLoading = activeAgent ? Boolean(picker.loadingAgents[activeAgent.id]) : false;
      title = modelLoading && activeModels.length === 0 ? "Models" : `Models ${activeModels.length}`;
      tabs = picker.agents.map((a) => a.id);
      rows = activeModels.map((model) => {
        const metaParts = [model.group, model.description].filter(Boolean);
        if (activeAgent?.id === picker.currentAgentId && model.id === picker.currentModelId) {
          metaParts.push("current");
        }
        return {
          key: model.id,
          label: model.name && model.name !== model.id ? `${model.id} (${model.name})` : model.id,
          meta: metaParts.length > 0 ? metaParts.join(" · ") : undefined,
        };
      });
      break;
    }
    case "sessions": {
      const scoped = filterSessionsByScope(picker.sessions, picker.scope, picker.cwd);
      title = `Sessions ${scoped.length}`;
      tabs = ["This Repo", "All"];
      rows = scoped.map((sess, idx) => ({
        key: sess.id,
        label: `#${idx + 1} ${sess.title}`,
        meta: `${formatRelativeTime(sess.updatedAt)} · ${sess.activeAgentId}/${sess.activeModelId}${
          sess.worktreePath ? " [wt]" : ""
        }${sess.status !== "idle" ? ` · ${sess.status}` : ""}${
          sess.id === picker.activeSessionId ? " *" : ""
        }`,
      }));
      break;
    }
    case "mode":
      title = `Modes ${picker.modes.length}`;
      rows = picker.modes.map((m) => ({
        key: m,
        label: m,
        meta: m === picker.currentMode ? "current" : undefined,
      }));
      break;
    case "help": {
      const cat = picker.categories[picker.activeCategoryIndex] ?? "All";
      const filtered =
        cat === "All"
          ? SLASH_COMMANDS
          : SLASH_COMMANDS.filter((c) => c.category === cat);
      title = `Commands ${filtered.length}`;
      tabs = [...picker.categories];
      rows = filtered.map((cmd) => ({
        key: cmd.name,
        label: `/${cmd.name}`,
        meta: cmd.description,
      }));
      break;
    }
    case "worktree":
      title = `Worktree ${picker.actions.length}`;
      tabs = ["Actions"];
      rows = picker.actions.map((act) => ({
        key: act.id,
        label: act.label,
        meta: act.description,
      }));
      break;
  }

  const activeTabIndex =
    picker.kind === "help"
      ? picker.activeCategoryIndex
      : picker.kind === "model"
        ? picker.activeAgentIndex
        : picker.kind === "sessions"
          ? picker.scope === "repo"
            ? 0
            : 1
          : 0;
  const confirmDeleteTarget =
    picker.kind === "sessions" && picker.confirmDeleteSessionId
      ? picker.sessions.find((s) => s.id === picker.confirmDeleteSessionId)
      : undefined;
  const footerHint =
    picker.kind === "sessions" && picker.renaming
      ? "enter save     esc cancel"
      : picker.kind === "sessions" && confirmDeleteTarget
        ? "y confirm delete     n/esc cancel"
        : picker.kind === "sessions"
          ? "↑↓ navigate   tab/←→ scope   enter switch   r rename   d delete   esc close"
          : picker.kind === "help"
            ? "↑↓ navigate     tab/←→ category     enter open     esc close"
            : picker.kind === "model"
              ? "↑↓ navigate     tab/←→ agent     enter use     esc close"
              : "↑↓ navigate     enter use     esc close";

  const totalRows = rows.length;
  const visibleCount = Math.min(totalRows, maxVisibleRows);
  const clampedSelected =
    totalRows > 0 ? Math.max(0, Math.min(picker.selectedIndex, totalRows - 1)) : 0;
  const halfWindow = Math.floor(visibleCount / 2);
  const startIndex =
    totalRows <= visibleCount
      ? 0
      : Math.max(0, Math.min(totalRows - visibleCount, clampedSelected - halfWindow));
  const endIndex = startIndex + visibleCount;
  const visibleRows = rows.slice(startIndex, endIndex);
  const hiddenAbove = startIndex;
  const hiddenBelow = totalRows - endIndex;

  return (
    <Box flexDirection="column">
      <HorizontalRule maxWidth={terminalWidth} />
      <PanelHeader
        title={title}
        tabs={tabs}
        activeTabIndex={activeTabIndex}
        maxWidth={terminalWidth}
      />
      <Text> </Text>
      {picker.kind === "model" && modelLoading && rows.length === 0 ? (
        <Text bold color={FX_THEME.bright}>
          {"  loading models..."}
        </Text>
      ) : null}
      {picker.kind === "model" && !modelLoading && rows.length === 0 ? (
        <Text color={FX_THEME.muted}>
          {"  no models advertised — use /model <id>"}
        </Text>
      ) : null}
      {hiddenAbove > 0 ? (
        <Text color={FX_THEME.muted}>{`  ↑ ${hiddenAbove} more`}</Text>
      ) : null}
      {visibleRows.map((row, offset) => {
        const idx = startIndex + offset;
        const selected = idx === clampedSelected;
        const labelText = `  ${row.label}`;
        const metaText = row.meta ?? "";
        const gap = Math.max(2, 24 - labelText.length);
        return (
          <Box key={row.key} flexDirection="row">
            <Text color={selected ? FX_THEME.bright : FX_THEME.muted} bold={selected}>
              {labelText}
            </Text>
            {metaText ? (
              <Text
                color={
                  row.unavailable
                    ? FX_THEME.error
                    : selected
                      ? FX_THEME.subtle
                      : FX_THEME.muted
                }
              >
                {" ".repeat(gap)}
                {metaText}
              </Text>
            ) : null}
          </Box>
        );
      })}
      {hiddenBelow > 0 ? (
        <Text color={FX_THEME.muted}>{`  ↓ ${hiddenBelow} more`}</Text>
      ) : null}
      {picker.kind === "sessions" && picker.renaming ? (
        <Text bold color={FX_THEME.bright}>
          {`  Rename: ${picker.renaming.draft}█`}
        </Text>
      ) : null}
      {picker.kind === "sessions" && confirmDeleteTarget ? (
        <Text bold color={FX_THEME.error}>
          {`  Delete "${confirmDeleteTarget.title}"? (y/n)`}
        </Text>
      ) : null}
      <HorizontalRule maxWidth={terminalWidth} />
      <Text color={FX_THEME.muted}>{footerHint}</Text>
    </Box>
  );
}

/**
 * Root `fx`-inspired scrollback-first Ink application wiring `<Static>` history,
 * live streaming, inline permission approvals, session strip, and multi-line composer.
 */
export function App({
  service,
  registry,
  worktreeManager,
  cwd,
  initialSessionId,
  initialPicker,
  initialWarnings = [],
  version = "0.1.0",
}: AppProps): React.JSX.Element {
  const { exit } = useApp();
  const seqRef = useRef(0);
  const nextId = (prefix: string) => `${prefix}-${++seqRef.current}`;

  const sessionOrderRef = useRef<string[]>([]);
  const [sessions, setSessions] = useState<Session[]>(() => {
    const merged = mergeSessionsStable(service.listSessions(), []);
    sessionOrderRef.current = merged.nextOrder;
    return merged.ordered;
  });
  const [activeSessionId, setActiveSessionId] = useState<string>(() => {
    if (initialSessionId && sessionOrderRef.current.includes(initialSessionId)) {
      return initialSessionId;
    }
    return sessionOrderRef.current[0] ?? "";
  });

  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;

  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;

  const [scrollbackItems, setScrollbackItems] = useState<ScrollbackEntry[]>(() => {
    const agents = registry.list();
    const initialSessions = sessions;
    const targetId =
      initialSessionId && initialSessions.some((s) => s.id === initialSessionId)
        ? initialSessionId
        : initialSessions[0]?.id;

    const entries: ScrollbackEntry[] = [
      {
        id: `banner-${++seqRef.current}`,
        kind: "banner",
        version,
        cwd,
        agents,
      },
    ];

    for (const warning of initialWarnings) {
      entries.push({
        id: `init-warn-${++seqRef.current}`,
        kind: "notice",
        level: "warning",
        text: warning,
      });
    }

    if (targetId) {
      const targetIdx = initialSessions.findIndex((s) => s.id === targetId);
      const targetSession = initialSessions[targetIdx];
      const turns = service.getTurns(targetId);
      if (targetSession && turns.length > 0) {
        entries.push({
          id: `init-div-${++seqRef.current}`,
          kind: "divider",
          label: formatSessionDividerLabel(targetSession, targetIdx),
        });
        const recent = turns.slice(-REPLAY_TURN_LIMIT);
        if (turns.length > recent.length) {
          entries.push({
            id: `init-trunc-${++seqRef.current}`,
            kind: "notice",
            level: "info",
            text: `(${turns.length - recent.length} earlier turns omitted from replay)`,
          });
        }
        for (const turn of recent) {
          entries.push({
            id: `init-turn-${++seqRef.current}-${turn.id}`,
            kind: "turn",
            turn,
          });
        }
      }
    }

    return entries;
  });

  const [liveStreams, setLiveStreams] = useState<Record<string, LiveStreamState>>({});
  const [staticKey, setStaticKey] = useState(0);
  const liveStreamsRef = useRef<Record<string, LiveStreamState>>({});
  liveStreamsRef.current = liveStreams;
  const pendingDeltasRef = useRef<
    Record<string, Array<{ kind: "thought" | "text"; delta: string }>>
  >({});
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const [pendingBySession, setPendingBySession] = useState<Record<string, PermissionRequest[]>>(
    () => {
      const grouped: Record<string, PermissionRequest[]> = {};
      for (const req of service.getPendingPermissions()) {
        grouped[req.sessionId] = [...(grouped[req.sessionId] ?? []), req];
      }
      return grouped;
    },
  );
  const [picker, setPickerState] = useState<PickerState | null>(() => {
    if (initialPicker !== "sessions" || sessions.length === 0) {
      return null;
    }
    const scope = sessions.some((s) => s.cwd === cwd) ? "repo" : "all";
    const scoped = filterSessionsByScope(sessions, scope, cwd);
    const idx = Math.max(0, scoped.findIndex((s) => s.id === activeSessionId));
    return {
      kind: "sessions",
      sessions,
      activeSessionId,
      cwd,
      scope,
      selectedIndex: idx,
    };
  });
  const pickerRef = useRef<PickerState | null>(picker);
  const setPicker = (next: PickerState | null | ((prev: PickerState | null) => PickerState | null)) => {
    const resolved = typeof next === "function" ? next(pickerRef.current) : next;
    pickerRef.current = resolved;
    setPickerState(resolved);
  };

  const inFlightPromptsRef = useRef(new Set<string>());
  const pendingCancelRef = useRef(new Set<string>());
  const composerControlRef = useRef<ComposerHandle | null>(null);
  const permissionControlRef = useRef<PermissionPromptHandle | null>(null);

  const appendScrollback = (...items: ScrollbackEntry[]) => {
    setScrollbackItems((prev) => [...prev, ...items]);
  };

  const appendNotice = (level: NoticeLevel, text: string) => {
    appendScrollback({
      id: nextId("notice"),
      kind: "notice",
      level,
      text,
    });
  };

  const refreshSessions = () => {
    const merged = mergeSessionsStable(service.listSessions(), sessionOrderRef.current);
    sessionOrderRef.current = merged.nextOrder;
    sessionsRef.current = merged.ordered;
    setSessions(merged.ordered);
    return merged.ordered;
  };

  const switchToSession = (targetId: string) => {
    const currentSessions = refreshSessions();
    const idx = currentSessions.findIndex((s) => s.id === targetId);
    const target = currentSessions[idx];
    if (!target) {
      appendNotice("error", `Session '${targetId}' not found.`);
      return;
    }

    activeSessionIdRef.current = target.id;
    setActiveSessionId(target.id);
    setPicker(null);

    const entries: ScrollbackEntry[] = [
      {
        id: nextId("div"),
        kind: "divider",
        label: formatSessionDividerLabel(target, idx),
      },
    ];

    const turns = service.getTurns(target.id);
    const recent = turns.slice(-REPLAY_TURN_LIMIT);
    if (turns.length > recent.length) {
      entries.push({
        id: nextId("replay-note"),
        kind: "notice",
        level: "info",
        text: `(${turns.length - recent.length} earlier turns omitted from replay)`,
      });
    }
    for (const turn of recent) {
      entries.push({
        id: nextId(`replay-${turn.id}`),
        kind: "turn",
        turn,
      });
    }

    appendScrollback(...entries);
  };

  const cycleSession = (delta: -1 | 1) => {
    const list = sessionsRef.current;
    if (list.length <= 1) {
      return;
    }
    const currentIdx = list.findIndex((s) => s.id === activeSessionIdRef.current);
    const nextIdx =
      currentIdx === -1 ? 0 : (currentIdx + delta + list.length) % list.length;
    const target = list[nextIdx];
    if (target && target.id !== activeSessionIdRef.current) {
      switchToSession(target.id);
    }
  };

  const clearLiveStream = (sessionId: string) => {
    delete pendingDeltasRef.current[sessionId];
    setLiveStreams((prev) => {
      if (!prev[sessionId]) return prev;
      const next = { ...prev };
      delete next[sessionId];
      return next;
    });
  };

  const flushPendingDeltas = () => {
    if (flushTimerRef.current !== null) {
      clearTimeout(flushTimerRef.current);
      flushTimerRef.current = null;
    }
    const batch = pendingDeltasRef.current;
    const sessionIds = Object.keys(batch);
    if (sessionIds.length === 0) return;
    pendingDeltasRef.current = {};

    setLiveStreams((prev) => {
      const next = { ...prev };
      for (const sid of sessionIds) {
        const items = batch[sid];
        if (!items || items.length === 0) continue;
        let segments = next[sid]?.segments ?? [];
        for (const item of items) {
          segments = appendLiveTextSegment(segments, item.kind, item.delta);
        }
        next[sid] = { segments };
      }
      return next;
    });
  };

  const syncPendingPermissions = (sessionId: string) => {
    const remaining = service.getPendingPermissions(sessionId);
    setPendingBySession((prev) => {
      if (remaining.length === 0) {
        if (!(sessionId in prev)) {
          return prev;
        }
        const next = { ...prev };
        delete next[sessionId];
        return next;
      }
      return {
        ...prev,
        [sessionId]: remaining,
      };
    });
  };

  useEffect(() => {
    const handleEvent = (event: SessionChangeEvent) => {
      switch (event.type) {
        case "session_created": {
          const updated = refreshSessions();
          setPicker((prev) =>
            prev?.kind === "sessions" ? { ...prev, sessions: updated } : prev,
          );
          break;
        }

        case "session_updated": {
          if (event.session.status === "idle" || event.session.status === "error") {
            pendingCancelRef.current.delete(event.session.id);
            clearLiveStream(event.session.id);
          }
          syncPendingPermissions(event.session.id);
          const updated = refreshSessions();
          setPicker((prev) =>
            prev?.kind === "sessions" ? { ...prev, sessions: updated } : prev,
          );
          break;
        }

        case "session_deleted": {
          clearLiveStream(event.sessionId);
          const updated = refreshSessions();
          setPicker((prev) =>
            prev?.kind === "sessions" ? { ...prev, sessions: updated } : prev,
          );
          break;
        }

        case "turn_added": {
          if (event.turn.role === "assistant") {
            pendingCancelRef.current.delete(event.sessionId);
            clearLiveStream(event.sessionId);
          }
          if (event.sessionId === activeSessionIdRef.current) {
            appendScrollback({
              id: nextId(`turn-${event.turn.id}`),
              kind: "turn",
              turn: event.turn,
            });
          }
          break;
        }

        case "permission_requested": {
          if (pendingCancelRef.current.delete(event.sessionId)) {
            void service.cancelTurn(event.sessionId).catch(() => {});
          }
          syncPendingPermissions(event.sessionId);
          break;
        }

        case "permission_resolved": {
          syncPendingPermissions(event.sessionId);
          break;
        }

        case "warning": {
          appendNotice("warning", event.message);
          break;
        }

        case "stream": {
          if (pendingCancelRef.current.delete(event.sessionId)) {
            void service.cancelTurn(event.sessionId).catch(() => {});
          }
          const acpEvent = event.event;
          if (acpEvent.type === "text_delta" || acpEvent.type === "thought_delta") {
            const kind = acpEvent.type === "thought_delta" ? "thought" : "text";
            const queue = pendingDeltasRef.current[event.sessionId] ?? [];
            queue.push({ kind, delta: acpEvent.text });
            pendingDeltasRef.current[event.sessionId] = queue;
            if (flushTimerRef.current === null) {
              flushTimerRef.current = setTimeout(flushPendingDeltas, 30);
            }
          } else if (acpEvent.type === "tool_call") {
            flushPendingDeltas();
            setLiveStreams((prev) => {
              const cur = prev[event.sessionId] ?? { segments: [] };
              return {
                ...prev,
                [event.sessionId]: {
                  segments: upsertLiveToolSegment(cur.segments, acpEvent.toolCall),
                },
              };
            });
          } else if (acpEvent.type === "tool_call_update") {
            flushPendingDeltas();
            setLiveStreams((prev) => {
              const cur = prev[event.sessionId] ?? { segments: [] };
              return {
                ...prev,
                [event.sessionId]: {
                  segments: patchLiveToolSegment(cur.segments, acpEvent),
                },
              };
            });
          } else if (
            acpEvent.type === "error" &&
            acpEvent.fatal &&
            !inFlightPromptsRef.current.has(event.sessionId) &&
            event.sessionId === activeSessionIdRef.current
          ) {
            appendNotice("error", acpEvent.message);
          }
          break;
        }
      }
    };

    const unsub = service.onChange(handleEvent);
    return () => {
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      unsub();
    };
  }, [service]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId) ?? sessions[0],
    [sessions, activeSessionId],
  );

  // Pre-warm the active ACP agent in the background on startup and agent switches
  // so `/model` and the first prompt respond without cold-start delay.
  useEffect(() => {
    if (!activeSession || activeSession.status === "running") {
      return;
    }
    void service.getAvailableModels(activeSession.id, { forceRefresh: true }).catch(() => {
      // Ignore background warmup failures; explicit user actions surface errors.
    });
  }, [service, activeSession?.id, activeSession?.activeAgentId]);

  const activePermissions = activeSession
    ? (pendingBySession[activeSession.id] ?? [])
    : [];
  const activePermission = activePermissions[0];
  const isActiveRunning = activeSession?.status === "running";
  const isActiveBusy =
    activeSession?.status === "running" || activeSession?.status === "needs-approval";

  const activePermissionRef = useRef(activePermission);
  activePermissionRef.current = activePermission;
  const isActiveBusyRef = useRef(isActiveBusy);
  isActiveBusyRef.current = isActiveBusy;

  const handleCancelTurn = () => {
    const targetId = activeSessionIdRef.current;
    if (!targetId) return;
    if (!liveStreamsRef.current[targetId]) {
      pendingCancelRef.current.add(targetId);
    }
    void service.cancelTurn(targetId).catch((err) => {
      appendNotice("error", err instanceof Error ? err.message : String(err));
    });
  };

  const handleQuit = () => {
    exit();
  };

  const composerActive = !activePermission && !picker;

  // Single always-mounted input/paste router eliminates Ink raw-mode cycling and
  // 1-frame useEffect gaps when PermissionPrompt or InlinePicker opens.
  usePaste(
    (text) => {
      if (!activePermissionRef.current && !pickerRef.current) {
        composerControlRef.current?.handlePaste(text);
      }
    },
    { isActive: true },
  );

  useInput(
    (input, key) => {
      if (key.ctrl && input.toLowerCase() === "c") {
        handleQuit();
        return;
      }
      if (key.ctrl && input.toLowerCase() === "n" && !pickerRef.current) {
        cycleSession(1);
        return;
      }
      if (key.ctrl && input.toLowerCase() === "p" && !pickerRef.current) {
        cycleSession(-1);
        return;
      }

      if (activePermissionRef.current) {
        if (key.escape) {
          if (isActiveBusyRef.current) {
            handleCancelTurn();
          } else {
            syncPendingPermissions(activePermissionRef.current.sessionId);
          }
          return;
        }
        permissionControlRef.current?.handleInput(input, key);
        return;
      }

      if (pickerRef.current) {
        const curPicker = pickerRef.current;
        if (curPicker.kind === "sessions" && curPicker.renaming) {
          const renaming = curPicker.renaming;
          if (key.escape) {
            setPicker(renaming.closeOnFinish ? null : { ...curPicker, renaming: undefined });
            return;
          }
          if (key.return) {
            const nextTitle = renaming.draft.trim();
            if (nextTitle) {
              try {
                service.renameSession(renaming.sessionId, nextTitle);
                const updatedList = refreshSessions();
                if (renaming.closeOnFinish) {
                  setPicker(null);
                  appendNotice("success", `Renamed session → ${nextTitle}`);
                } else {
                  setPicker({
                    ...curPicker,
                    sessions: updatedList,
                    renaming: undefined,
                  });
                }
              } catch (err) {
                appendNotice("error", err instanceof Error ? err.message : String(err));
              }
            }
            return;
          }
          if (key.backspace || key.delete) {
            setPicker({
              ...curPicker,
              renaming: { ...renaming, draft: renaming.draft.slice(0, -1) },
            });
            return;
          }
          if (!key.ctrl && !key.meta && input.length > 0) {
            const clean = input.replace(/[\r\n]/g, "");
            if (clean) {
              setPicker({
                ...curPicker,
                renaming: { ...renaming, draft: renaming.draft + clean },
              });
            }
          }
          return;
        }

        if (curPicker.kind === "sessions" && curPicker.confirmDeleteSessionId) {
          const targetId = curPicker.confirmDeleteSessionId;
          if (input.toLowerCase() === "y") {
            void deleteSessionFromPicker(targetId).catch((err) => {
              appendNotice("error", err instanceof Error ? err.message : String(err));
            });
            return;
          }
          if (input.toLowerCase() === "n" || key.escape) {
            setPicker({ ...curPicker, confirmDeleteSessionId: undefined });
          }
          return;
        }

        if (key.escape) {
          setPicker(null);
          return;
        }
        if (
          (curPicker.kind === "help" ||
            curPicker.kind === "model" ||
            curPicker.kind === "sessions") &&
          (key.tab || key.leftArrow || key.rightArrow)
        ) {
          const delta: -1 | 1 = key.leftArrow || (key.tab && key.shift) ? -1 : 1;
          cyclePickerTab(delta);
          return;
        }
        if (curPicker.kind === "sessions" && !key.ctrl && !key.meta) {
          const scoped = filterSessionsByScope(curPicker.sessions, curPicker.scope, curPicker.cwd);
          const chosen = scoped[curPicker.selectedIndex];
          if (chosen && input.toLowerCase() === "r") {
            setPicker({
              ...curPicker,
              renaming: { sessionId: chosen.id, draft: chosen.title },
            });
            return;
          }
          if (chosen && (input.toLowerCase() === "d" || key.delete || key.backspace)) {
            if (chosen.status === "running" || chosen.status === "needs-approval") {
              appendNotice(
                "warning",
                `Cannot delete session '${chosen.title}' while it is '${chosen.status}'.`,
              );
              return;
            }
            setPicker({ ...curPicker, confirmDeleteSessionId: chosen.id });
            return;
          }
        }
        if (key.upArrow || (key.ctrl && input.toLowerCase() === "p")) {
          handlePickerMove(-1);
          return;
        }
        if (key.downArrow || key.tab || (key.ctrl && input.toLowerCase() === "n")) {
          handlePickerMove(1);
          return;
        }
        if (key.pageUp) {
          handlePickerMove(-8);
          return;
        }
        if (key.pageDown) {
          handlePickerMove(8);
          return;
        }
        if (key.return) {
          handlePickerConfirm();
        }
        return;
      }

      composerControlRef.current?.handleInput(input, key);
    },
    { isActive: true },
  );

  const handlePermissionDecision = (requestId: string, decision: PermissionDecision) => {
    void service.resolvePermission(requestId, decision).catch((err) => {
      appendNotice("error", err instanceof Error ? err.message : String(err));
    });
  };

  const applyAgentSwitch = async (session: Session, agentId: string, modelId?: string) => {
    const resolved = registry.get(agentId);
    if (!resolved) {
      const known = registry
        .list()
        .map((a) => a.id)
        .join(", ");
      appendNotice("error", `Unknown agent '${agentId}'. Available ids: ${known}`);
      return;
    }
    if (!resolved.available) {
      appendNotice(
        "error",
        `Agent '${agentId}' is unavailable.${resolved.installHint ? ` ${resolved.installHint}` : ""}`,
      );
      return;
    }

    const updated = await service.switchAgent(session.id, agentId, modelId);
    refreshSessions();
    appendNotice("success", `Switched agent → ${updated.activeAgentId}/${updated.activeModelId}`);
  };

  const applyModelSwitch = async (session: Session, modelId: string) => {
    const updated = await service.setModel(session.id, modelId);
    refreshSessions();
    appendNotice("success", `Switched model → ${updated.activeAgentId}/${updated.activeModelId}`);
  };

  const applyModeSwitch = async (session: Session, rawMode: string) => {
    if (!EXECUTION_MODES.includes(rawMode as ExecutionMode)) {
      appendNotice(
        "error",
        `Invalid mode '${rawMode}'. Valid modes: ${EXECUTION_MODES.join(", ")}.`,
      );
      return;
    }
    const updated = await service.setMode(session.id, rawMode as ExecutionMode);
    refreshSessions();
    appendNotice("success", `Mode set → ${updated.mode}`);
  };

  const handleClearConversation = async (session: Session, previousTitle?: string) => {
    if (
      inFlightPromptsRef.current.has(session.id) ||
      session.status === "running" ||
      session.status === "needs-approval"
    ) {
      appendNotice("warning", `Cannot clear while session is '${session.status}'.`);
      return;
    }

    if (previousTitle?.trim()) {
      service.renameSession(session.id, previousTitle.trim());
    }

    const created = await service.createSession({
      title: session.worktreePath ? `Worktree ${crypto.randomUUID().slice(0, 6)}` : "Main Session",
      cwd: session.cwd,
      activeAgentId: session.activeAgentId,
      activeModelId: session.activeModelId,
      mode: session.mode,
      worktreePath: session.worktreePath,
      worktreeBranch: session.worktreeBranch,
    });

    refreshSessions();
    activeSessionIdRef.current = created.id;
    setActiveSessionId(created.id);
    setPicker(null);
    clearLiveStream(session.id);

    if (process.stdout.isTTY) {
      process.stdout.write("\x1b[2J\x1b[3J\x1b[H");
    }

    setStaticKey((prev) => prev + 1);
    setScrollbackItems([
      {
        id: nextId("banner"),
        kind: "banner",
        version,
        cwd: created.worktreePath ?? created.cwd,
        agents: registry.list(),
      },
    ]);
  };

  const handleCreateSession = async (worktree: boolean, title?: string) => {
    const baseAgent =
      (activeSession && registry.get(activeSession.activeAgentId)?.available
        ? registry.get(activeSession.activeAgentId)
        : undefined) ?? registry.list().find((a) => a.available);

    if (!baseAgent) {
      appendNotice("error", "No available ACP agents configured. Run 'loomx doctor'.");
      return;
    }

    const sessionId = crypto.randomUUID();
    let targetCwd = activeSession?.cwd ?? cwd;
    let worktreePath: string | null = null;
    let worktreeBranch: string | null = null;

    if (worktree) {
      if (!(await worktreeManager.isGitRepo(targetCwd))) {
        appendNotice("error", `Cannot create worktree: '${targetCwd}' is not a git repository.`);
        return;
      }
      const repoRoot = (await worktreeManager.getRepoRoot(targetCwd)) ?? targetCwd;
      const wt = await worktreeManager.createWorktree(repoRoot, sessionId);
      targetCwd = repoRoot;
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branchName;
    }

    const created = await service.createSession({
      id: sessionId,
      title: title ?? (worktree ? `Worktree ${sessionId.slice(0, 6)}` : "New Session"),
      cwd: targetCwd,
      activeAgentId: baseAgent.id,
      activeModelId:
        activeSession && activeSession.activeAgentId === baseAgent.id
          ? activeSession.activeModelId
          : baseAgent.defaultModel ?? baseAgent.models[0] ?? "default",
      mode: activeSession?.mode ?? "ask",
      worktreePath,
      worktreeBranch,
    });

    switchToSession(created.id);
    if (worktreePath && worktreeBranch) {
      appendNotice("success", `Created worktree '${worktreeBranch}' at ${worktreePath}`);
    }
  };

  const handleDiffCommand = async (session: Session) => {
    const targetDir = session.worktreePath ?? session.cwd;
    if (!(await worktreeManager.isGitRepo(targetDir))) {
      appendNotice("warning", `'${targetDir}' is not a git repository.`);
      return;
    }
    const diff = await worktreeManager.getDiff(targetDir);
    if (!diff.trim()) {
      appendNotice("info", `Working tree clean in ${session.worktreeBranch ?? targetDir}.`);
      return;
    }
    appendScrollback({
      id: nextId("diff"),
      kind: "diff",
      title: session.worktreeBranch ?? targetDir,
      diff,
    });
  };

  const handleWorktreeCommand = async (
    session: Session,
    action: string | undefined,
    message: string | undefined,
  ) => {
    const subcommand = action ?? "status";
    if (!session.worktreePath || !session.worktreeBranch) {
      appendNotice(
        "info",
        `Session runs directly in ${session.cwd}. Use '/new --worktree [title]' to create an isolated worktree.`,
      );
      return;
    }

    switch (subcommand) {
      case "status": {
        const diff = await worktreeManager.getDiff(session.worktreePath);
        const dirty = diff.trim().length > 0 ? "dirty (uncommitted changes)" : "clean";
        appendNotice(
          "info",
          `Worktree branch: ${session.worktreeBranch}\nPath: ${session.worktreePath}\nStatus: ${dirty}`,
        );
        break;
      }

      case "diff":
        await handleDiffCommand(session);
        break;

      case "merge": {
        const targetBranch = await worktreeManager.getCurrentBranch(session.cwd);
        const result = await worktreeManager.mergeBack(
          session.cwd,
          session.worktreePath,
          session.worktreeBranch,
          targetBranch,
          message,
        );
        appendNotice(result.ok ? "success" : result.conflicted ? "warning" : "error", result.message);
        break;
      }

      case "remove": {
        if (
          session.status === "running" ||
          session.status === "needs-approval" ||
          inFlightPromptsRef.current.has(session.id)
        ) {
          appendNotice(
            "warning",
            `Cannot remove worktree while session is '${session.status}'.`,
          );
          break;
        }
        const removedPath = session.worktreePath;
        await worktreeManager.removeWorktree(session.cwd, removedPath, {
          deleteBranch: false,
        });
        await service.clearWorktree(session.id);
        refreshSessions();
        appendNotice(
          "success",
          `Removed worktree '${removedPath}' and switched session back to '${session.cwd}'.`,
        );
        break;
      }

      default:
        appendNotice("warning", "Usage: /worktree [status|diff|merge [commit message]|remove]");
        break;
    }
  };

  const handleComposerSubmit = (rawInput: string) => {
    const parsed = parseSlashCommand(rawInput);

    if (parsed.type === "quit") {
      handleQuit();
      return;
    }

    if (parsed.type === "help") {
      setPicker({
        kind: "help",
        categories: HELP_CATEGORIES,
        activeCategoryIndex: 0,
        selectedIndex: 0,
      });
      return;
    }

    if (parsed.type === "unknown") {
      appendNotice(
        "warning",
        `Unknown command '/${parsed.command}'. Type /help for available commands.`,
      );
      return;
    }

    if (parsed.type === "new") {
      void handleCreateSession(parsed.worktree, parsed.title).catch((err) => {
        appendNotice("error", err instanceof Error ? err.message : String(err));
      });
      return;
    }

    const session =
      sessionsRef.current.find((s) => s.id === activeSessionIdRef.current) ??
      sessionsRef.current[0] ??
      activeSession;
    if (!session) {
      appendNotice("error", "No active session. Run /new to create one.");
      return;
    }

    switch (parsed.type) {
      case "model": {
        if (!parsed.modelId) {
          const allAgents = registry.list();
          const availableAgents = allAgents.filter((a) => a.available);
          const tabAgents = availableAgents.length > 0 ? availableAgents : allAgents;
          const activeAgentIndex = Math.max(
            0,
            tabAgents.findIndex((a) => a.id === session.activeAgentId),
          );
          const modelsByAgent: Record<string, AvailableModelInfo[]> = {};
          const loadingAgents: Record<string, boolean> = {};

          for (const agent of tabAgents) {
            const cached = service.getCachedAvailableModels(session.id, agent.id);
            const fallback: AvailableModelInfo[] = agent.models.map((id) => ({ id, name: id }));
            modelsByAgent[agent.id] = cached.length > 0 ? cached : fallback;
            loadingAgents[agent.id] = false;
          }

          const initialAgent = tabAgents[activeAgentIndex];
          if (initialAgent) {
            const initialModels = modelsByAgent[initialAgent.id] ?? [];
            loadingAgents[initialAgent.id] = initialModels.length === 0;
          }

          const initialModels = initialAgent ? (modelsByAgent[initialAgent.id] ?? []) : [];
          const initialIdx = Math.max(
            0,
            initialModels.findIndex((m) => m.id === session.activeModelId),
          );

          // Open immediately (0ms) with cached models or a loading indicator.
          setPicker({
            kind: "model",
            agents: tabAgents,
            activeAgentIndex,
            modelsByAgent,
            loadingAgents,
            currentAgentId: session.activeAgentId,
            currentModelId: session.activeModelId,
            selectedIndex: initialIdx,
          });

          if (initialAgent) {
            const hasCached = (modelsByAgent[initialAgent.id]?.length ?? 0) > 0;
            void loadModelsForAgentTab(session, initialAgent, { forceRefresh: hasCached });
          }
          return;
        }
        void applyModelSwitch(session, parsed.modelId).catch((err) => {
          appendNotice("error", err instanceof Error ? err.message : String(err));
        });
        return;
      }

      case "mode": {
        if (!parsed.mode) {
          const currentIdx = Math.max(0, EXECUTION_MODES.indexOf(session.mode));
          setPicker({
            kind: "mode",
            modes: EXECUTION_MODES,
            currentMode: session.mode,
            selectedIndex: currentIdx,
          });
          return;
        }
        void applyModeSwitch(session, parsed.mode).catch((err) => {
          appendNotice("error", err instanceof Error ? err.message : String(err));
        });
        return;
      }

      case "sessions":
      case "resume": {
        const list = refreshSessions();
        if (parsed.target) {
          const numeric = Number(parsed.target);
          if (Number.isInteger(numeric) && numeric >= 1 && numeric <= list.length) {
            const target = list[numeric - 1]!;
            switchToSession(target.id);
            if (parsed.type === "resume") {
              void service.resumeSession(target.id).catch((err) => {
                appendNotice("error", err instanceof Error ? err.message : String(err));
              });
            }
            return;
          }
          const targetLower = parsed.target.toLowerCase();
          const matched = list.find(
            (s) =>
              s.id === parsed.target ||
              s.id.startsWith(parsed.target!) ||
              s.title.toLowerCase().includes(targetLower),
          );
          if (matched) {
            switchToSession(matched.id);
            if (parsed.type === "resume") {
              void service.resumeSession(matched.id).catch((err) => {
                appendNotice("error", err instanceof Error ? err.message : String(err));
              });
            }
          } else {
            appendNotice("error", `No session matching '${parsed.target}'.`);
          }
          return;
        }
        const scope = list.some((s) => s.cwd === cwd) ? "repo" : "all";
        const scoped = filterSessionsByScope(list, scope, cwd);
        const currentIdx = Math.max(
          0,
          scoped.findIndex((s) => s.id === session.id),
        );
        setPicker({
          kind: "sessions",
          sessions: list,
          activeSessionId: session.id,
          cwd,
          scope,
          selectedIndex: currentIdx,
        });
        return;
      }

      case "rename": {
        if (parsed.title) {
          try {
            const updated = service.renameSession(session.id, parsed.title);
            refreshSessions();
            appendNotice("success", `Renamed session → ${updated.title}`);
          } catch (err) {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          }
          return;
        }
        const list = refreshSessions();
        const scope = list.some((s) => s.cwd === cwd) ? "repo" : "all";
        const scoped = filterSessionsByScope(list, scope, cwd);
        const currentIdx = Math.max(
          0,
          scoped.findIndex((s) => s.id === session.id),
        );
        setPicker({
          kind: "sessions",
          sessions: list,
          activeSessionId: session.id,
          cwd,
          scope,
          selectedIndex: currentIdx,
          renaming: {
            sessionId: session.id,
            draft: session.title,
            closeOnFinish: true,
          },
        });
        return;
      }

      case "clear": {
        void handleClearConversation(session, parsed.previousTitle).catch((err) => {
          appendNotice("error", err instanceof Error ? err.message : String(err));
        });
        return;
      }

      case "diff": {
        void handleDiffCommand(session).catch((err) => {
          appendNotice("error", err instanceof Error ? err.message : String(err));
        });
        return;
      }

      case "worktree": {
        if (!parsed.action) {
          const actions = session.worktreePath
            ? [
                { id: "status" as const, label: "status", description: "show worktree status" },
                { id: "diff" as const, label: "diff", description: "show worktree diff" },
                { id: "merge" as const, label: "merge", description: "merge worktree into base" },
                { id: "remove" as const, label: "remove", description: "remove worktree" },
              ]
            : [
                {
                  id: "create" as const,
                  label: "new --worktree",
                  description: "start a new session in an isolated git worktree",
                },
              ];
          setPicker({ kind: "worktree", actions, selectedIndex: 0 });
          return;
        }
        void handleWorktreeCommand(session, parsed.action, parsed.message).catch((err) => {
          appendNotice("error", err instanceof Error ? err.message : String(err));
        });
        return;
      }

      case "prompt": {
        if (!parsed.text) {
          return;
        }
        if (
          inFlightPromptsRef.current.has(session.id) ||
          session.status === "running" ||
          session.status === "needs-approval"
        ) {
          appendNotice(
            "warning",
            session.status === "needs-approval"
              ? "Session is awaiting approval before continuing."
              : "Session is currently running (press Esc to cancel).",
          );
          return;
        }

        inFlightPromptsRef.current.add(session.id);
        void service
          .sendPrompt(session.id, parsed.text)
          .catch((err) => {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          })
          .finally(() => {
            inFlightPromptsRef.current.delete(session.id);
            const latest = service.getSession(session.id);
            if (!latest || latest.status !== "running") {
              clearLiveStream(session.id);
            }
          });
      }
    }
  };

  const loadModelsForAgentTab = async (
    session: Session,
    agent: ResolvedAgent,
    options: { forceRefresh?: boolean } = {},
  ) => {
    const fallbackModels: AvailableModelInfo[] = agent.models.map((id) => ({ id, name: id }));
    try {
      const discovered = await service.getAvailableModels(session.id, {
        agentId: agent.id,
        forceRefresh: options.forceRefresh,
      });
      const latestSession = service.getSession(session.id) ?? session;
      const resolvedModels = discovered.length > 0 ? discovered : fallbackModels;
      setPicker((prev) => {
        if (!prev || prev.kind !== "model") return prev;
        const wasLoading = Boolean(prev.loadingAgents[agent.id]);
        const isCurrentTab = prev.agents[prev.activeAgentIndex]?.id === agent.id;
        const preferredIdx =
          agent.id === latestSession.activeAgentId
            ? Math.max(0, resolvedModels.findIndex((m) => m.id === latestSession.activeModelId))
            : 0;
        const nextSelectedIndex = !isCurrentTab
          ? prev.selectedIndex
          : wasLoading
            ? preferredIdx
            : resolvedModels.length > 0
              ? Math.min(prev.selectedIndex, resolvedModels.length - 1)
              : 0;
        return {
          ...prev,
          modelsByAgent: {
            ...prev.modelsByAgent,
            [agent.id]: resolvedModels,
          },
          loadingAgents: {
            ...prev.loadingAgents,
            [agent.id]: false,
          },
          currentAgentId: latestSession.activeAgentId,
          currentModelId: latestSession.activeModelId,
          selectedIndex: nextSelectedIndex,
        };
      });
    } catch {
      setPicker((prev) => {
        if (!prev || prev.kind !== "model") return prev;
        return {
          ...prev,
          loadingAgents: {
            ...prev.loadingAgents,
            [agent.id]: false,
          },
        };
      });
    }
  };

  const deleteSessionFromPicker = async (targetId: string) => {
    const wasActive = targetId === activeSessionIdRef.current;
    await service.deleteSession(targetId);
    const remaining = refreshSessions();

    if (wasActive) {
      if (remaining.length > 0) {
        switchToSession(remaining[0]!.id);
      } else {
        setPicker(null);
        await handleCreateSession(false);
      }
      return;
    }

    setPicker((prev) => {
      if (!prev || prev.kind !== "sessions") return prev;
      const scoped = filterSessionsByScope(remaining, prev.scope, prev.cwd);
      return {
        ...prev,
        sessions: remaining,
        confirmDeleteSessionId: undefined,
        selectedIndex: scoped.length > 0 ? Math.min(prev.selectedIndex, scoped.length - 1) : 0,
      };
    });
  };

  const cyclePickerTab = (delta: -1 | 1) => {
    const current = pickerRef.current;
    if (!current) return;

    if (current.kind === "sessions") {
      setPicker((prev) => {
        if (!prev || prev.kind !== "sessions") return prev;
        return {
          ...prev,
          scope: prev.scope === "repo" ? "all" : "repo",
          selectedIndex: 0,
        };
      });
      return;
    }

    if (current.kind === "help") {
      setPicker((prev) => {
        if (!prev || prev.kind !== "help") return prev;
        const len = prev.categories.length;
        return {
          ...prev,
          activeCategoryIndex: (prev.activeCategoryIndex + delta + len) % len,
          selectedIndex: 0,
        };
      });
      return;
    }

    if (current.kind === "model" && current.agents.length > 0) {
      const nextIndex =
        (current.activeAgentIndex + delta + current.agents.length) % current.agents.length;
      const nextAgent = current.agents[nextIndex];
      if (!nextAgent) return;

      const cachedModels = current.modelsByAgent[nextAgent.id] ?? [];
      const shouldLoad = cachedModels.length === 0 && !current.loadingAgents[nextAgent.id];
      const nextSelectedIndex =
        nextAgent.id === current.currentAgentId
          ? Math.max(0, cachedModels.findIndex((m) => m.id === current.currentModelId))
          : 0;

      setPicker((prev) => {
        if (!prev || prev.kind !== "model") return prev;
        return {
          ...prev,
          activeAgentIndex: nextIndex,
          selectedIndex: nextSelectedIndex,
          loadingAgents: shouldLoad
            ? { ...prev.loadingAgents, [nextAgent.id]: true }
            : prev.loadingAgents,
        };
      });

      if (shouldLoad) {
        const session =
          sessionsRef.current.find((s) => s.id === activeSessionIdRef.current) ??
          sessionsRef.current[0] ??
          activeSession;
        if (session) {
          void loadModelsForAgentTab(session, nextAgent, { forceRefresh: false });
        }
      }
    }
  };

  const handlePickerMove = (delta: number) => {
    setPicker((prev) => {
      if (!prev) return null;
      let len = 0;
      switch (prev.kind) {
        case "model": {
          const activeAgent = prev.agents[prev.activeAgentIndex];
          len = activeAgent ? (prev.modelsByAgent[activeAgent.id] ?? []).length : 0;
          break;
        }
        case "sessions":
          len = filterSessionsByScope(prev.sessions, prev.scope, prev.cwd).length;
          break;
        case "mode":
          len = prev.modes.length;
          break;
        case "worktree":
          len = prev.actions.length;
          break;
        case "help": {
          const cat = prev.categories[prev.activeCategoryIndex] ?? "All";
          len =
            cat === "All"
              ? SLASH_COMMANDS.length
              : SLASH_COMMANDS.filter((c) => c.category === cat).length;
          break;
        }
      }
      if (len === 0) return prev;
      return {
        ...prev,
        selectedIndex: (((prev.selectedIndex + delta) % len) + len) % len,
      };
    });
  };

  const handlePickerConfirm = () => {
    const currentPicker = pickerRef.current;
    if (!currentPicker) return;
    setPicker(null);

    const session =
      sessionsRef.current.find((s) => s.id === activeSessionIdRef.current) ??
      sessionsRef.current[0] ??
      activeSession;
    switch (currentPicker.kind) {
      case "model": {
        const targetAgent = currentPicker.agents[currentPicker.activeAgentIndex];
        const models = targetAgent ? (currentPicker.modelsByAgent[targetAgent.id] ?? []) : [];
        const chosen = models[currentPicker.selectedIndex];
        if (targetAgent && chosen && session) {
          const action =
            targetAgent.id === session.activeAgentId
              ? applyModelSwitch(session, chosen.id)
              : applyAgentSwitch(session, targetAgent.id, chosen.id);
          void action.catch((err) => {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          });
        }
        break;
      }
      case "sessions": {
        const scoped = filterSessionsByScope(
          currentPicker.sessions,
          currentPicker.scope,
          currentPicker.cwd,
        );
        const chosen = scoped[currentPicker.selectedIndex];
        if (chosen && chosen.id !== activeSessionIdRef.current) {
          switchToSession(chosen.id);
        }
        break;
      }
      case "mode": {
        const chosen = currentPicker.modes[currentPicker.selectedIndex];
        if (chosen && session) {
          void applyModeSwitch(session, chosen).catch((err) => {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          });
        }
        break;
      }
      case "worktree": {
        const chosen = currentPicker.actions[currentPicker.selectedIndex];
        if (!chosen || !session) break;
        if (chosen.id === "create") {
          void handleCreateSession(true).catch((err) => {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          });
        } else {
          void handleWorktreeCommand(session, chosen.id, undefined).catch((err) => {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          });
        }
        break;
      }
      case "help": {
        const cat = currentPicker.categories[currentPicker.activeCategoryIndex] ?? "All";
        const filtered =
          cat === "All"
            ? SLASH_COMMANDS
            : SLASH_COMMANDS.filter((c) => c.category === cat);
        const chosen = filtered[currentPicker.selectedIndex];
        if (chosen && chosen.name !== "help") {
          handleComposerSubmit(`/${chosen.name}`);
        }
        break;
      }
    }
  };

  const handleCycleMode = () => {
    const session =
      sessionsRef.current.find((s) => s.id === activeSessionIdRef.current) ??
      sessionsRef.current[0];
    if (!session) return;
    const currentIdx = EXECUTION_MODES.indexOf(session.mode);
    const nextMode = EXECUTION_MODES[(currentIdx + 1) % EXECUTION_MODES.length]!;
    void applyModeSwitch(session, nextMode).catch((err) => {
      appendNotice("error", err instanceof Error ? err.message : String(err));
    });
  };

  const backgroundSummary = useMemo(() => {
    if (sessions.length <= 1) return undefined;
    const bg = sessions
      .map((s, idx) => ({ session: s, num: idx + 1 }))
      .filter(({ session }) => session.id !== activeSession?.id);
    const approval = bg.find(({ session }) => session.status === "needs-approval");
    if (approval) return `! #${approval.num} approval`;
    const runningCount = bg.filter(({ session }) => session.status === "running").length;
    if (runningCount > 0) return `${runningCount} bg running`;
    const errored = bg.find(({ session }) => session.status === "error");
    if (errored) return `✕ #${errored.num} error`;
    return undefined;
  }, [sessions, activeSession?.id]);

  const { rows: terminalRows, columns: terminalColumns } = useWindowSize();
  const liveStream = activeSession ? liveStreams[activeSession.id] : undefined;
  const showLiveStream =
    Boolean(activeSession) &&
    (isActiveBusy || Boolean(liveStream && liveStream.segments.length > 0));

  const worktreeBadge = activeSession?.worktreePath ? " [wt]" : "";
  const footerAgentLabel = activeSession
    ? `${activeSession.activeAgentId}/${activeSession.activeModelId}${worktreeBadge}`
    : undefined;

  return (
    <Box flexDirection="column">
      <Static key={staticKey} items={scrollbackItems}>
        {(item) => <ScrollbackItem key={item.id} item={item} />}
      </Static>

      {showLiveStream && activeSession ? (
        <LiveTurnView
          segments={liveStream?.segments ?? []}
          isActiveBusy={isActiveBusy}
          needsApproval={activeSession.status === "needs-approval"}
          agentLabel={`${activeSession.activeAgentId}/${activeSession.activeModelId}`}
          terminalRows={terminalRows ?? 24}
          terminalColumns={terminalColumns ?? 80}
        />
      ) : null}

      <Composer
        isBusy={isActiveBusy}
        isInputActive={false}
        showCursor={composerActive}
        hideFooter={Boolean(activePermission || picker)}
        agentLabel={footerAgentLabel}
        mode={activeSession?.mode}
        backgroundSummary={backgroundSummary}
        onSubmit={handleComposerSubmit}
        onCancelTurn={handleCancelTurn}
        onCycleMode={handleCycleMode}
        onNextSession={() => cycleSession(1)}
        onPrevSession={() => cycleSession(-1)}
        onQuit={handleQuit}
        controlRef={composerControlRef}
      />

      {activePermission ? (
        <PermissionPrompt
          request={activePermission}
          pendingCount={activePermissions.length}
          onDecision={handlePermissionDecision}
          isActive={false}
          controlRef={permissionControlRef}
        />
      ) : null}

      {picker && !activePermission ? <InlinePicker picker={picker} /> : null}
    </Box>
  );
}

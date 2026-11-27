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
  initialWarnings?: string[];
  version?: string;
}

interface LiveStreamState {
  text: string;
  thought: string;
  toolCalls: ToolCallRecord[];
}

type PickerState =
  | {
      kind: "agent";
      items: ResolvedAgent[];
      selectedIndex: number;
    }
  | {
      kind: "model";
      agentId: string;
      models: AvailableModelInfo[];
      currentModelId: string;
      selectedIndex: number;
      loading?: boolean;
    }
  | {
      kind: "sessions";
      sessions: Session[];
      activeSessionId: string;
      selectedIndex: number;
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
  hasThought,
  needsApproval,
  agentLabel,
}: {
  active: boolean;
  hasThought: boolean;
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
  const verb = hasThought ? "Thinking" : "Working";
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
        status: update.status ?? "in_progress",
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
    output: update.output ?? prev.output,
    diff: update.diff ?? prev.diff,
    locations: update.locations ?? prev.locations,
  };
  return next;
}

function InlinePicker({
  picker,
}: {
  picker: PickerState;
}): React.JSX.Element {
  const { columns } = useWindowSize();
  const terminalWidth = Math.max(40, columns ?? 80);

  let title = "";
  let tabs: string[] = ["All"];
  let rows: Array<{ key: string; label: string; meta?: string; unavailable?: boolean }> = [];

  switch (picker.kind) {
    case "agent":
      title = `Agents ${picker.items.length}`;
      rows = picker.items.map((agent) => ({
        key: agent.id,
        label: `${agent.id} (${agent.name})`,
        meta: agent.available
          ? `${agent.defaultModel ?? agent.models[0] ?? ""}`.trim()
          : "unavailable",
        unavailable: !agent.available,
      }));
      break;
    case "model":
      title = picker.loading && picker.models.length === 0 ? "Models" : `Models ${picker.models.length}`;
      tabs = [picker.agentId];
      rows = picker.models.map((model) => {
        const metaParts = [model.group, model.description].filter(Boolean);
        if (model.id === picker.currentModelId) {
          metaParts.push("current");
        }
        return {
          key: model.id,
          label: model.name && model.name !== model.id ? `${model.id} (${model.name})` : model.id,
          meta: metaParts.length > 0 ? metaParts.join(" · ") : undefined,
        };
      });
      break;
    case "sessions":
      title = `Sessions ${picker.sessions.length}`;
      rows = picker.sessions.map((sess, idx) => ({
        key: sess.id,
        label: `#${idx + 1} ${sess.title}`,
        meta: `${sess.activeAgentId}/${sess.activeModelId} · ${sess.status}${
          sess.worktreePath ? " [wt]" : ""
        }${sess.id === picker.activeSessionId ? " *" : ""}`,
      }));
      break;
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

  const activeTabIndex = picker.kind === "help" ? picker.activeCategoryIndex : 0;
  const footerHint =
    picker.kind === "help"
      ? "↑↓ navigate     tab category     enter open     esc close"
      : "↑↓ navigate     enter use     esc close";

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
      {picker.kind === "model" && picker.loading && rows.length === 0 ? (
        <Text bold color={FX_THEME.bright}>
          {"  loading models..."}
        </Text>
      ) : null}
      {rows.map((row, idx) => {
        const selected = idx === picker.selectedIndex;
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
  const liveStreamsRef = useRef<Record<string, LiveStreamState>>({});
  liveStreamsRef.current = liveStreams;

  const [pendingBySession, setPendingBySession] = useState<Record<string, PermissionRequest[]>>(
    () => {
      const grouped: Record<string, PermissionRequest[]> = {};
      for (const req of service.getPendingPermissions()) {
        grouped[req.sessionId] = [...(grouped[req.sessionId] ?? []), req];
      }
      return grouped;
    },
  );
  const [picker, setPickerState] = useState<PickerState | null>(null);
  const pickerRef = useRef<PickerState | null>(null);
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
    setLiveStreams((prev) => {
      if (!prev[sessionId]) return prev;
      const next = { ...prev };
      delete next[sessionId];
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
          refreshSessions();
          break;
        }

        case "session_updated": {
          if (event.session.status === "idle" || event.session.status === "error") {
            pendingCancelRef.current.delete(event.session.id);
            clearLiveStream(event.session.id);
          }
          syncPendingPermissions(event.session.id);
          refreshSessions();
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
          if (acpEvent.type === "text_delta") {
            setLiveStreams((prev) => {
              const cur = prev[event.sessionId] ?? { text: "", thought: "", toolCalls: [] };
              return {
                ...prev,
                [event.sessionId]: { ...cur, text: cur.text + acpEvent.text },
              };
            });
          } else if (acpEvent.type === "thought_delta") {
            setLiveStreams((prev) => {
              const cur = prev[event.sessionId] ?? { text: "", thought: "", toolCalls: [] };
              return {
                ...prev,
                [event.sessionId]: { ...cur, thought: cur.thought + acpEvent.text },
              };
            });
          } else if (acpEvent.type === "tool_call") {
            setLiveStreams((prev) => {
              const cur = prev[event.sessionId] ?? { text: "", thought: "", toolCalls: [] };
              return {
                ...prev,
                [event.sessionId]: {
                  ...cur,
                  toolCalls: upsertToolCall(cur.toolCalls, acpEvent.toolCall),
                },
              };
            });
          } else if (acpEvent.type === "tool_call_update") {
            setLiveStreams((prev) => {
              const cur = prev[event.sessionId] ?? { text: "", thought: "", toolCalls: [] };
              return {
                ...prev,
                [event.sessionId]: {
                  ...cur,
                  toolCalls: patchToolCall(cur.toolCalls, acpEvent),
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

    return service.onChange(handleEvent);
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
        if (key.escape) {
          setPicker(null);
          return;
        }
        if (key.tab && pickerRef.current.kind === "help") {
          setPicker((prev) => {
            if (!prev || prev.kind !== "help") return prev;
            return {
              ...prev,
              activeCategoryIndex: (prev.activeCategoryIndex + 1) % prev.categories.length,
              selectedIndex: 0,
            };
          });
          return;
        }
        if (key.upArrow || (key.ctrl && input.toLowerCase() === "p")) {
          handlePickerMove(-1);
          return;
        }
        if (key.downArrow || key.tab || (key.ctrl && input.toLowerCase() === "n")) {
          handlePickerMove(1);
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

  const handleCreateSession = async (worktree: boolean, title?: string) => {
    const baseAgent =
      (activeSession && registry.get(activeSession.activeAgentId)?.available
        ? registry.get(activeSession.activeAgentId)
        : undefined) ?? registry.list().find((a) => a.available);

    if (!baseAgent) {
      appendNotice("error", "No available ACP agents configured. Run 'loom doctor'.");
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
      case "agent": {
        if (!parsed.agentId) {
          const allAgents = registry.list();
          const currentIdx = Math.max(
            0,
            allAgents.findIndex((a) => a.id === session.activeAgentId),
          );
          setPicker({ kind: "agent", items: allAgents, selectedIndex: currentIdx });
          return;
        }
        void applyAgentSwitch(session, parsed.agentId, parsed.modelId).catch((err) => {
          appendNotice("error", err instanceof Error ? err.message : String(err));
        });
        return;
      }

      case "model": {
        if (!parsed.modelId) {
          const cached = service.getCachedAvailableModels(session.id);
          const agent = registry.get(session.activeAgentId);
          const fallbackModels: AvailableModelInfo[] = (agent?.models ?? []).map((id) => ({
            id,
            name: id,
          }));

          const initialModels = cached.length > 0 ? cached : fallbackModels;
          const initialIdx = Math.max(
            0,
            initialModels.findIndex((m) => m.id === session.activeModelId),
          );

          // Open immediately (0ms) with cached models or a loading indicator.
          setPicker({
            kind: "model",
            agentId: session.activeAgentId,
            models: initialModels,
            currentModelId: session.activeModelId,
            selectedIndex: initialIdx,
            loading: cached.length === 0,
          });

          void service
            .getAvailableModels(session.id, { forceRefresh: cached.length > 0 })
            .then((discovered) => {
              const latestSession = service.getSession(session.id) ?? session;
              const resolvedModels = discovered.length > 0 ? discovered : fallbackModels;
              if (resolvedModels.length === 0) {
                setPicker((prev) => (prev?.kind === "model" ? null : prev));
                appendNotice(
                  "info",
                  `No models advertised for '${session.activeAgentId}'. Use /model <id>.`,
                );
                return;
              }
              setPicker((prev) => {
                if (!prev || prev.kind !== "model" || prev.agentId !== session.activeAgentId) {
                  return prev;
                }
                const nextIdx = Math.max(
                  0,
                  resolvedModels.findIndex((m) => m.id === latestSession.activeModelId),
                );
                return {
                  kind: "model",
                  agentId: prev.agentId,
                  models: resolvedModels,
                  currentModelId: latestSession.activeModelId,
                  selectedIndex: prev.loading ? nextIdx : Math.min(prev.selectedIndex, resolvedModels.length - 1),
                  loading: false,
                };
              });
            })
            .catch(() => {
              setPicker((prev) => {
                if (!prev || prev.kind !== "model") return prev;
                if (prev.models.length === 0) return null;
                return { ...prev, loading: false };
              });
            });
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

      case "sessions": {
        const list = refreshSessions();
        if (parsed.target) {
          const numeric = Number(parsed.target);
          if (Number.isInteger(numeric) && numeric >= 1 && numeric <= list.length) {
            switchToSession(list[numeric - 1]!.id);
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
          } else {
            appendNotice("error", `No session matching '${parsed.target}'.`);
          }
          return;
        }
        const currentIdx = Math.max(
          0,
          list.findIndex((s) => s.id === session.id),
        );
        setPicker({
          kind: "sessions",
          sessions: list,
          activeSessionId: session.id,
          selectedIndex: currentIdx,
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

  const handlePickerMove = (delta: -1 | 1) => {
    setPicker((prev) => {
      if (!prev) return null;
      let len = 0;
      switch (prev.kind) {
        case "agent":
          len = prev.items.length;
          break;
        case "model":
          len = prev.models.length;
          break;
        case "sessions":
          len = prev.sessions.length;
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
        selectedIndex: (prev.selectedIndex + delta + len) % len,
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
      case "agent": {
        const chosen = currentPicker.items[currentPicker.selectedIndex];
        if (chosen && session) {
          void applyAgentSwitch(session, chosen.id).catch((err) => {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          });
        }
        break;
      }
      case "model": {
        const chosen = currentPicker.models[currentPicker.selectedIndex];
        if (chosen && session) {
          void applyModelSwitch(session, chosen.id).catch((err) => {
            appendNotice("error", err instanceof Error ? err.message : String(err));
          });
        }
        break;
      }
      case "sessions": {
        const chosen = currentPicker.sessions[currentPicker.selectedIndex];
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
    (isActiveBusy ||
      Boolean(
        liveStream &&
          (liveStream.text.length > 0 ||
            liveStream.thought.length > 0 ||
            liveStream.toolCalls.length > 0),
      ));

  // Keep the live dynamic region strictly below terminal height (counting wrapped
  // visual rows, not just '\n') so Ink's cursor-up redraw never leaks into scrollback.
  const liveToolCalls = liveStream ? liveStream.toolCalls.slice(-4) : [];
  const toolVisualRows = liveToolCalls.length > 0 ? Math.min(liveToolCalls.length + 1, 5) + 1 : 0;
  const maxLiveVisualRows = Math.max(3, (terminalRows ?? 24) - 10 - toolVisualRows);
  const wrapWidth = Math.max(20, (terminalColumns ?? 80) - 4);
  const allLiveTextLines = liveStream?.text ? liveStream.text.split("\n") : [];

  let usedVisualRows = 0;
  let startIdx = allLiveTextLines.length;
  for (let i = allLiveTextLines.length - 1; i >= 0; i--) {
    const lineRows = Math.max(1, Math.ceil((allLiveTextLines[i]?.length ?? 0) / wrapWidth));
    if (usedVisualRows + lineRows > maxLiveVisualRows && startIdx < allLiveTextLines.length) {
      break;
    }
    usedVisualRows += lineRows;
    startIdx = i;
  }
  const hiddenLiveTextLines = startIdx;
  const visibleLiveTextLines =
    hiddenLiveTextLines > 0 ? allLiveTextLines.slice(startIdx) : allLiveTextLines;

  const worktreeBadge = activeSession?.worktreePath ? " [wt]" : "";
  const footerAgentLabel = activeSession
    ? `${activeSession.activeAgentId}/${activeSession.activeModelId}${worktreeBadge}`
    : undefined;

  return (
    <Box flexDirection="column">
      <Static items={scrollbackItems}>
        {(item) => <ScrollbackItem key={item.id} item={item} />}
      </Static>

      {showLiveStream && activeSession ? (
        <Box flexDirection="column" marginBottom={1}>
          {liveToolCalls.length > 0 ? (
            <Box
              flexDirection="column"
              marginBottom={visibleLiveTextLines.length > 0 || isActiveBusy ? 1 : 0}
            >
              <ToolCallGroupView toolCalls={liveToolCalls} />
            </Box>
          ) : null}
          {visibleLiveTextLines.length > 0 ? (
            <Box flexDirection="column" marginBottom={isActiveBusy ? 1 : 0}>
              {hiddenLiveTextLines > 0 ? (
                <Text color={FX_THEME.muted}>… ({hiddenLiveTextLines} lines above)</Text>
              ) : null}
              <MarkdownView content={visibleLiveTextLines.join("\n")} wrap="truncate-end" />
            </Box>
          ) : null}
          <ShimmerActivity
            active={isActiveBusy}
            hasThought={Boolean(liveStream?.thought && !liveStream?.text)}
            needsApproval={activeSession.status === "needs-approval"}
            agentLabel={`${activeSession.activeAgentId}/${activeSession.activeModelId}`}
          />
        </Box>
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

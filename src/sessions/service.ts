import * as acp from "@agentclientprotocol/sdk";
import { statSync } from "node:fs";
import {
  extractCurrentModelValue,
  extractModelOptionValues,
  findModelConfigOption,
  resolveSupportedModeId,
  UnsupportedCapabilityError,
  type AcpConnection,
} from "../acp/client";
import { ProcessManager } from "../acp/manager";
import type { AgentRegistry } from "../agents/registry";
import {
  createInitialSession,
  type AcpEvent,
  type AvailableModelInfo,
  type ExecutionMode,
  type PermissionDecision,
  type PermissionRequest,
  type Session,
  type ToolCallRecord,
  type Turn,
  type TurnSegment,
} from "../types";
import { SessionDb } from "./db";
import { buildHandoffPrompt } from "./handoff";

export type SessionChangeEvent =
  | { type: "session_created"; session: Session }
  | { type: "session_updated"; session: Session }
  | { type: "session_deleted"; sessionId: string }
  | { type: "turn_added"; sessionId: string; turn: Turn }
  | { type: "permission_requested"; sessionId: string; request: PermissionRequest }
  | {
      type: "permission_resolved";
      sessionId: string;
      requestId: string;
      decision: PermissionDecision;
    }
  | { type: "warning"; sessionId: string; message: string }
  | { type: "stream"; sessionId: string; event: AcpEvent };

export interface SessionServiceOptions {
  db?: SessionDb;
  dbPath?: string;
  registry: AgentRegistry;
  processManager?: ProcessManager;
}

export interface CreateSessionOptions {
  id?: string;
  title?: string;
  cwd: string;
  activeAgentId: string;
  activeModelId?: string;
  mode?: ExecutionMode;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
}

export interface ResumeSessionResult {
  session: Session;
  resumedVia: "load" | "handoff" | "new";
  warnings: string[];
}

interface PendingHandoffState {
  agentId: string;
  isResume: boolean;
}

interface PendingPermissionEntry {
  request: PermissionRequest;
  connection: AcpConnection;
  agentId: string;
}

type ActiveSegment =
  | { type: "thought"; textParts: string[] }
  | { type: "text"; textParts: string[] }
  | { type: "tools"; toolCalls: Map<string, ToolCallRecord> };

interface ActiveTurnTracker {
  agentId: string;
  textParts: string[];
  toolCalls: Map<string, ToolCallRecord>;
  segments: ActiveSegment[];
}

function finalizeTurnSegments(segments: ActiveSegment[]): TurnSegment[] | undefined {
  const out: TurnSegment[] = [];
  for (const seg of segments) {
    if (seg.type === "thought") {
      const text = seg.textParts.join("");
      if (!text.trim()) continue;
      const last = out[out.length - 1];
      if (last && last.type === "thought") {
        last.text += text;
      } else {
        out.push({ type: "thought", text });
      }
    } else if (seg.type === "text") {
      const text = seg.textParts.join("");
      if (!text.trim()) continue;
      const last = out[out.length - 1];
      if (last && last.type === "text") {
        last.text += text;
      } else {
        out.push({ type: "text", text });
      }
    } else {
      const calls = [...seg.toolCalls.values()];
      if (calls.length === 0) continue;
      const last = out[out.length - 1];
      if (last && last.type === "tools") {
        last.toolCalls.push(...calls);
      } else {
        out.push({ type: "tools", toolCalls: calls });
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function upsertTrackerToolSegment(segments: ActiveSegment[], record: ToolCallRecord): void {
  for (const seg of segments) {
    if (seg.type === "tools" && seg.toolCalls.has(record.id)) {
      seg.toolCalls.set(record.id, { ...record });
      return;
    }
  }
  const last = segments[segments.length - 1];
  if (last && last.type === "tools") {
    last.toolCalls.set(record.id, { ...record });
    return;
  }
  if (last && last.type === "text" && !last.textParts.join("").trim()) {
    const prevTools = segments[segments.length - 2];
    if (prevTools && prevTools.type === "tools") {
      prevTools.toolCalls.set(record.id, { ...record });
      return;
    }
  }
  segments.push({ type: "tools", toolCalls: new Map([[record.id, { ...record }]]) });
}

interface PreparedAgentSession {
  session: Session;
  conn: AcpConnection;
  nativeSessionId: string;
  resumedVia: "load" | "handoff" | "new";
  warnings: string[];
}

function isExistingDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function isUnsupportedSetterError(err: unknown): boolean {
  return (
    err instanceof UnsupportedCapabilityError ||
    (err instanceof acp.RequestError && err.code === -32601)
  );
}

function isInvalidParamsError(err: unknown): boolean {
  return err instanceof acp.RequestError && err.code === -32602;
}

const MAX_AUTO_TITLE_CHARS = 48;

function isDefaultSessionTitle(title: string): boolean {
  return (
    title === "New Session" ||
    title === "Main Session" ||
    /^Worktree [0-9a-f]{6}$/i.test(title)
  );
}

/**
 * Derives a compact, readable session title from the first non-empty line of a prompt.
 */
export function deriveSessionTitleFromPrompt(prompt: string): string | undefined {
  const firstLine = prompt
    .split(/\r?\n/)
    .map((line) => line.replace(/^[#>\s*-]+/, "").trim())
    .find((line) => line.length > 0);
  if (!firstLine) {
    return undefined;
  }
  const normalized = firstLine.replace(/\s+/g, " ").trim();
  if (!normalized) {
    return undefined;
  }
  if (normalized.length <= MAX_AUTO_TITLE_CHARS) {
    return normalized;
  }
  const slice = normalized.slice(0, MAX_AUTO_TITLE_CHARS - 1);
  const lastSpace = slice.lastIndexOf(" ");
  const cut = lastSpace >= Math.floor(MAX_AUTO_TITLE_CHARS * 0.5) ? slice.slice(0, lastSpace) : slice;
  return `${cut.trimEnd()}…`;
}

/**
 * Orchestrates Loom sessions across SQLite persistence, ACP processes, live resume,
 * mid-session agent handoff, and background permission queuing.
 */
export class SessionService {
  private readonly db: SessionDb;
  private readonly ownsDb: boolean;
  private readonly registry: AgentRegistry;
  private readonly processManager: ProcessManager;
  private readonly ownsProcessManager: boolean;

  private readonly listeners = new Set<(event: SessionChangeEvent) => void>();
  private readonly subscribedConnections = new Map<AcpConnection, () => void>();
  private readonly warmSessions = new Map<string, string>();
  private readonly pendingHandoff = new Map<string, PendingHandoffState>();
  private readonly pendingPermissions = new Map<string, PendingPermissionEntry>();
  private readonly activeTurnTrackers = new Map<string, ActiveTurnTracker>();
  private readonly availableModelsByAgent = new Map<string, AvailableModelInfo[]>();
  private readonly inFlightModelDiscovery = new Map<string, Promise<AvailableModelInfo[]>>();
  private readonly manuallyRenamedSessions = new Set<string>();
  private readonly autoTitledSessions = new Set<string>();

  private shuttingDown = false;

  constructor(options: SessionServiceOptions) {
    this.ownsDb = !options.db;
    this.db = options.db ?? new SessionDb(options.dbPath);
    this.registry = options.registry;
    this.ownsProcessManager = !options.processManager;
    this.processManager = options.processManager ?? new ProcessManager();
    this.db.resetOrphanedStatuses();
  }

  /**
   * Registers a listener for session, turn, permission, warning, and stream changes.
   */
  onChange(listener: (event: SessionChangeEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  /**
   * Creates and persists a new Loom session defaulting to `cwd` (`worktreePath` optional).
   */
  async createSession(input: CreateSessionOptions): Promise<Session> {
    const resolvedAgent = this.registry.get(input.activeAgentId);
    const command = this.registry.resolveCommand(input.activeAgentId);
    if (!command) {
      const hint = resolvedAgent?.installHint ? ` ${resolvedAgent.installHint}` : "";
      throw new Error(`Agent '${input.activeAgentId}' is not available.${hint}`);
    }

    const activeModelId =
      input.activeModelId ??
      resolvedAgent?.defaultModel ??
      resolvedAgent?.models[0] ??
      "default";

    const session = createInitialSession({
      id: input.id ?? crypto.randomUUID(),
      title: input.title ?? "New Session",
      cwd: input.cwd,
      activeAgentId: input.activeAgentId,
      activeModelId,
      mode: input.mode ?? "ask",
      worktreePath: input.worktreePath ?? null,
      worktreeBranch: input.worktreeBranch ?? null,
    });

    const created = this.db.createSession(session);
    this.emitChange({ type: "session_created", session: created });
    return created;
  }

  /**
   * Returns all persisted sessions ordered by most recently updated first.
   */
  listSessions(): Session[] {
    return this.db.listSessions();
  }

  /**
   * Returns a single persisted session by id, or `null` if not found.
   */
  getSession(sessionId: string): Session | null {
    return this.db.getSession(sessionId);
  }

  /**
   * Returns the canonical turn history for `sessionId`.
   */
  getTurns(sessionId: string): Turn[] {
    return this.db.getTurns(sessionId);
  }

  /**
   * Returns pending permission requests, optionally filtered to a single `sessionId`.
   */
  getPendingPermissions(sessionId?: string): PermissionRequest[] {
    const results: PermissionRequest[] = [];
    for (const entry of this.pendingPermissions.values()) {
      if (sessionId === undefined || entry.request.sessionId === sessionId) {
        results.push(entry.request);
      }
    }
    return results;
  }

  /**
   * Live-resumes a persisted session in a new runtime process, restoring via `loadSession`
   * when supported or falling back to `newSession` + context handoff, and falling back to
   * `cwd` with a warning if its saved `worktreePath` no longer exists.
   */
  async resumeSession(sessionId: string): Promise<ResumeSessionResult> {
    const existing = this.requireSession(sessionId);
    if (this.activeTurnTrackers.has(sessionId)) {
      return { session: existing, resumedVia: "load", warnings: [] };
    }

    const prepared = await this.prepareAgentSession(existing, { forceReload: true });
    const refreshed =
      this.db.updateSession(sessionId, {
        status: this.getPendingPermissions(sessionId).length > 0 ? "needs-approval" : "idle",
        errorMessage: null,
      }) ?? prepared.session;

    this.emitChange({ type: "session_updated", session: refreshed });

    return {
      session: refreshed,
      resumedVia: prepared.resumedVia,
      warnings: prepared.warnings,
    };
  }

  /**
   * Switches the active agent (and optionally model) for `sessionId` mid-session.
   */
  async switchAgent(sessionId: string, agentId: string, modelId?: string): Promise<Session> {
    const session = this.requireSession(sessionId);
    if (session.status === "running" || session.status === "needs-approval") {
      throw new Error(
        `Cannot switch agent while session '${sessionId}' is '${session.status}'`,
      );
    }

    const resolvedAgent = this.registry.get(agentId);
    const command = this.registry.resolveCommand(agentId);
    if (!command) {
      const hint = resolvedAgent?.installHint ? ` ${resolvedAgent.installHint}` : "";
      throw new Error(`Agent '${agentId}' is not available.${hint}`);
    }

    if (agentId === session.activeAgentId) {
      if (modelId && modelId !== session.activeModelId) {
        return this.setModel(sessionId, modelId);
      }
      if (session.status === "error") {
        const cleared = this.db.updateSession(sessionId, {
          status: "idle",
          errorMessage: null,
        })!;
        this.emitChange({ type: "session_updated", session: cleared });
        return cleared;
      }
      return session;
    }

    const nextModelId =
      modelId ?? resolvedAgent?.defaultModel ?? resolvedAgent?.models[0] ?? session.activeModelId;

    this.warmSessions.delete(sessionId);
    this.pendingHandoff.delete(sessionId);

    const updated = this.db.updateSession(sessionId, {
      activeAgentId: agentId,
      activeModelId: nextModelId,
      status: "idle",
      errorMessage: null,
    })!;

    this.emitChange({ type: "session_updated", session: updated });
    return updated;
  }

  /**
   * Synchronously returns cached available models for `agentId` (defaulting to
   * `sessionId`'s active agent) from memory or SQLite, or `[]` if not yet discovered.
   */
  getCachedAvailableModels(sessionId: string, agentId?: string): AvailableModelInfo[] {
    const session = this.requireSession(sessionId);
    const targetAgentId = agentId ?? session.activeAgentId;
    const mem = this.availableModelsByAgent.get(targetAgentId);
    if (mem && mem.length > 0) {
      return mem;
    }
    const persisted = this.db.getAgentModels(targetAgentId);
    if (persisted.length > 0) {
      this.availableModelsByAgent.set(targetAgentId, persisted);
      return persisted;
    }
    return [];
  }

  /**
   * Returns available models advertised by the target ACP agent (defaulting to
   * `sessionId`'s active agent). Warms the ACP session if models have not yet
   * been discovered (or when `forceRefresh` is true).
   */
  async getAvailableModels(
    sessionId: string,
    options: { agentId?: string; forceRefresh?: boolean } = {},
  ): Promise<AvailableModelInfo[]> {
    const session = this.requireSession(sessionId);
    const targetAgentId = options.agentId ?? session.activeAgentId;
    if (!options.forceRefresh) {
      const cached = this.getCachedAvailableModels(sessionId, targetAgentId);
      if (cached.length > 0) {
        return cached;
      }
    }

    const isActiveAgent = targetAgentId === session.activeAgentId;
    if (isActiveAgent && session.status === "running") {
      return this.getCachedAvailableModels(sessionId, targetAgentId);
    }

    const existing = this.inFlightModelDiscovery.get(targetAgentId);
    if (existing) {
      return existing;
    }

    const task = (async () => {
      if (isActiveAgent) {
        const prepared = await this.prepareAgentSession(session);
        const discovered = prepared.conn.getAvailableModels(prepared.nativeSessionId);
        if (discovered.length > 0) {
          this.availableModelsByAgent.set(targetAgentId, discovered);
          this.db.setAgentModels(targetAgentId, discovered);
        }
        return discovered;
      }

      const command = this.registry.resolveCommand(targetAgentId);
      if (!command) {
        return [];
      }
      const effectiveCwd =
        session.worktreePath && isExistingDirectory(session.worktreePath)
          ? session.worktreePath
          : session.cwd;
      const conn = await this.processManager.acquire(session.id, targetAgentId, command, effectiveCwd);
      this.attachConnectionListeners(conn, session.id, targetAgentId);

      let nativeSessionId = this.db.getAgentBinding(session.id, targetAgentId);
      if (nativeSessionId && conn.supportsLoadSession) {
        try {
          await conn.loadSession(nativeSessionId, effectiveCwd);
        } catch (err) {
          if (
            !(err instanceof UnsupportedCapabilityError) &&
            !(err instanceof acp.RequestError)
          ) {
            throw err;
          }
          nativeSessionId = null;
        }
      } else if (nativeSessionId && !this.processManager.get(session.id, targetAgentId)) {
        nativeSessionId = null;
      }

      if (!nativeSessionId) {
        const created = await conn.newSession(effectiveCwd);
        nativeSessionId = created.sessionId;
        this.db.setAgentBinding(session.id, targetAgentId, nativeSessionId);
      }

      const discovered = conn.getAvailableModels(nativeSessionId);
      if (discovered.length > 0) {
        this.availableModelsByAgent.set(targetAgentId, discovered);
        this.db.setAgentModels(targetAgentId, discovered);
      }
      return discovered;
    })().finally(() => {
      this.inFlightModelDiscovery.delete(targetAgentId);
    });

    this.inFlightModelDiscovery.set(targetAgentId, task);
    return task;
  }

  /**
   * Renames `sessionId` manually, preventing later auto-title overwrites.
   */
  renameSession(sessionId: string, title: string): Session {
    this.requireSession(sessionId);
    const trimmed = title.trim();
    if (!trimmed) {
      throw new Error("Session title cannot be empty.");
    }
    this.manuallyRenamedSessions.add(sessionId);
    this.autoTitledSessions.delete(sessionId);
    const updated = this.db.updateSession(sessionId, { title: trimmed })!;
    this.emitChange({ type: "session_updated", session: updated });
    return updated;
  }

  /**
   * Deletes `sessionId` and releases any bound ACP processes when idle.
   */
  async deleteSession(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    if (
      this.activeTurnTrackers.has(sessionId) ||
      session.status === "running" ||
      session.status === "needs-approval"
    ) {
      throw new Error(`Cannot delete session '${sessionId}' while it is '${session.status}'.`);
    }

    this.warmSessions.delete(sessionId);
    this.pendingHandoff.delete(sessionId);
    this.manuallyRenamedSessions.delete(sessionId);
    this.autoTitledSessions.delete(sessionId);
    await this.processManager.releaseSession(sessionId);
    this.pruneClosedConnections();

    this.db.deleteSession(sessionId);
    this.emitChange({ type: "session_deleted", sessionId });
  }

  /**
   * Updates the active model for `sessionId` and syncs any warm ACP session before persisting.
   */
  async setModel(sessionId: string, modelId: string): Promise<Session> {
    const session = this.requireSession(sessionId);
    const warm = this.getWarmAgentConnection(session);
    if (warm) {
      await this.trySetModel(warm.conn, warm.nativeSessionId, modelId);
    }

    const updated = this.db.updateSession(sessionId, { activeModelId: modelId })!;
    this.emitChange({ type: "session_updated", session: updated });
    return updated;
  }

  /**
   * Updates the execution mode for `sessionId` and syncs any warm ACP session before persisting.
   */
  async setMode(sessionId: string, mode: ExecutionMode): Promise<Session> {
    const session = this.requireSession(sessionId);
    const warm = this.getWarmAgentConnection(session);
    if (warm) {
      await this.trySetMode(warm.conn, warm.nativeSessionId, mode);
    }

    const updated = this.db.updateSession(sessionId, { mode })!;
    this.emitChange({ type: "session_updated", session: updated });
    return updated;
  }

  /**
   * Detaches a removed worktree from `sessionId` and releases any process bound to that path.
   */
  async clearWorktree(sessionId: string): Promise<Session> {
    const session = this.requireSession(sessionId);
    if (
      this.activeTurnTrackers.has(sessionId) ||
      session.status === "running" ||
      session.status === "needs-approval"
    ) {
      throw new Error(
        `Cannot detach worktree while session '${sessionId}' is '${session.status}'`,
      );
    }

    this.warmSessions.delete(sessionId);
    await this.processManager.releaseSession(sessionId);
    this.pruneClosedConnections();

    const updated = this.db.updateSession(sessionId, {
      worktreePath: null,
      worktreeBranch: null,
    })!;
    this.emitChange({ type: "session_updated", session: updated });
    return updated;
  }

  /**
   * Sends a user prompt to the active agent for `sessionId`, injecting any pending context
   * handoff or delta summary, and persists both user and assistant turns to SQLite.
   */
  async sendPrompt(sessionId: string, text: string): Promise<Turn> {
    const current = this.requireSession(sessionId);
    if (
      this.activeTurnTrackers.has(sessionId) ||
      current.status === "running" ||
      current.status === "needs-approval"
    ) {
      throw new Error(`Session '${sessionId}' is already busy (${current.status})`);
    }

    const runningSession = this.db.updateSession(sessionId, {
      status: "running",
      errorMessage: null,
    })!;
    this.emitChange({ type: "session_updated", session: runningSession });

    const tracker: ActiveTurnTracker = {
      agentId: runningSession.activeAgentId,
      textParts: [],
      toolCalls: new Map(),
      segments: [],
    };
    this.activeTurnTrackers.set(sessionId, tracker);

    let preparedConn: AcpConnection | undefined;
    let userTurnRecorded = false;

    try {
      const prepared = await this.prepareAgentSession(runningSession);
      preparedConn = prepared.conn;
      const activeSession = prepared.session;

      const priorTurns = this.db.getTurns(sessionId);
      const handoffState = this.pendingHandoff.get(sessionId);
      let promptText = text;
      if (handoffState && handoffState.agentId === activeSession.activeAgentId) {
        const preamble = buildHandoffPrompt(
          priorTurns,
          activeSession.activeAgentId,
          handoffState.isResume,
        );
        if (preamble) {
          promptText = `${preamble}\n\n${text}`;
        }
      }

      const userTurn: Turn = {
        id: crypto.randomUUID(),
        sessionId,
        role: "user",
        agentId: activeSession.activeAgentId,
        modelId: activeSession.activeModelId,
        content: text,
        toolCalls: [],
        createdAt: Date.now(),
      };
      this.db.addTurn(userTurn);
      userTurnRecorded = true;
      this.emitChange({ type: "turn_added", sessionId, turn: userTurn });

      if (
        isDefaultSessionTitle(activeSession.title) &&
        !this.manuallyRenamedSessions.has(sessionId)
      ) {
        const autoTitle = deriveSessionTitleFromPrompt(text);
        if (autoTitle) {
          this.autoTitledSessions.add(sessionId);
          const titled = this.db.updateSession(sessionId, { title: autoTitle });
          if (titled) {
            this.emitChange({ type: "session_updated", session: titled });
          }
        }
      }

      await prepared.conn.prompt(prepared.nativeSessionId, promptText);
      this.pendingHandoff.delete(sessionId);

      const segments = finalizeTurnSegments(tracker.segments);
      const assistantTurn: Turn = {
        id: crypto.randomUUID(),
        sessionId,
        role: "assistant",
        agentId: activeSession.activeAgentId,
        modelId: activeSession.activeModelId,
        content: tracker.textParts.join(""),
        toolCalls: [...tracker.toolCalls.values()],
        ...(segments ? { segments } : {}),
        createdAt: Date.now(),
      };
      this.db.addTurn(assistantTurn);
      this.emitChange({ type: "turn_added", sessionId, turn: assistantTurn });

      this.clearSessionPermissions(sessionId, preparedConn);

      const idleSession = this.db.updateSession(sessionId, {
        status: "idle",
        errorMessage: null,
      })!;
      this.emitChange({ type: "session_updated", session: idleSession });

      return assistantTurn;
    } catch (err) {
      this.warmSessions.delete(sessionId);
      this.clearSessionPermissions(sessionId, preparedConn);

      if (userTurnRecorded && (tracker.textParts.length > 0 || tracker.toolCalls.size > 0)) {
        const segments = finalizeTurnSegments(tracker.segments);
        const partialTurn: Turn = {
          id: crypto.randomUUID(),
          sessionId,
          role: "assistant",
          agentId: tracker.agentId,
          modelId: runningSession.activeModelId,
          content: tracker.textParts.join(""),
          toolCalls: [...tracker.toolCalls.values()],
          ...(segments ? { segments } : {}),
          createdAt: Date.now(),
        };
        this.db.addTurn(partialTurn);
        this.emitChange({ type: "turn_added", sessionId, turn: partialTurn });
      }

      if (!this.shuttingDown) {
        const message = err instanceof Error ? err.message : String(err);
        const errored = this.db.updateSession(sessionId, {
          status: "error",
          errorMessage: message,
        });
        if (errored) {
          this.emitChange({ type: "session_updated", session: errored });
        }
      }
      throw err;
    } finally {
      this.activeTurnTrackers.delete(sessionId);
    }
  }

  /**
   * Cancels the currently active turn for `sessionId`, if one is running.
   */
  async cancelTurn(sessionId: string): Promise<void> {
    const session = this.requireSession(sessionId);
    const conn = this.processManager.get(sessionId, session.activeAgentId);
    const nativeSessionId = this.db.getAgentBinding(sessionId, session.activeAgentId);
    try {
      if (conn && nativeSessionId) {
        await conn.cancel(nativeSessionId);
      }
    } finally {
      this.clearSessionPermissions(sessionId);
      const latest = this.db.getSession(sessionId);
      if (latest?.status === "needs-approval" && !this.shuttingDown) {
        const nextStatus = this.activeTurnTrackers.has(sessionId) ? "running" : "idle";
        const updated = this.db.updateSession(sessionId, { status: nextStatus });
        if (updated) {
          this.emitChange({ type: "session_updated", session: updated });
        }
      }
    }
  }

  /**
   * Resolves a queued ACP `session/request_permission` prompt with the user's decision.
   */
  async resolvePermission(requestId: string, decision: PermissionDecision): Promise<void> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }

    await pending.connection.replyPermission(requestId, decision);
    this.pendingPermissions.delete(requestId);

    const { sessionId } = pending.request;
    const hasMorePending = this.getPendingPermissions(sessionId).length > 0;
    const nextStatus = hasMorePending
      ? "needs-approval"
      : this.activeTurnTrackers.has(sessionId)
        ? "running"
        : "idle";

    const updated = this.db.updateSession(sessionId, { status: nextStatus });
    this.emitChange({
      type: "permission_resolved",
      sessionId,
      requestId,
      decision,
    });
    if (updated) {
      this.emitChange({ type: "session_updated", session: updated });
    }
  }

  /**
   * Shuts down supervised ACP processes, event subscriptions, and owned resources.
   */
  async shutdown(): Promise<void> {
    this.shuttingDown = true;
    for (const unsub of this.subscribedConnections.values()) {
      unsub();
    }
    this.subscribedConnections.clear();
    this.pendingPermissions.clear();
    this.warmSessions.clear();
    this.pendingHandoff.clear();
    this.listeners.clear();

    if (this.ownsProcessManager) {
      await this.processManager.shutdownAll();
    }
    if (this.ownsDb) {
      this.db.close();
    }
  }

  private requireSession(sessionId: string): Session {
    const session = this.db.getSession(sessionId);
    if (!session) {
      throw new Error(`Session '${sessionId}' not found`);
    }
    return session;
  }

  private async prepareAgentSession(
    initialSession: Session,
    options: { forceReload?: boolean } = {},
  ): Promise<PreparedAgentSession> {
    let session = initialSession;
    const warnings: string[] = [];

    if (session.worktreePath && !isExistingDirectory(session.worktreePath)) {
      const warning = `Worktree path '${session.worktreePath}' no longer exists on disk; falling back to '${session.cwd}'.`;
      warnings.push(warning);
      this.warmSessions.delete(session.id);
      session =
        this.db.updateSession(session.id, {
          worktreePath: null,
          worktreeBranch: null,
        }) ?? { ...session, worktreePath: null, worktreeBranch: null };
      this.emitChange({ type: "warning", sessionId: session.id, message: warning });
      this.emitChange({ type: "session_updated", session });
    }

    const effectiveCwd = session.worktreePath ?? session.cwd;
    const agentId = session.activeAgentId;
    const resolvedAgent = this.registry.get(agentId);
    const command = this.registry.resolveCommand(agentId);
    if (!command) {
      const hint = resolvedAgent?.installHint ? ` ${resolvedAgent.installHint}` : "";
      const message = `Agent '${agentId}' is not available.${hint}`;
      const errored = this.db.updateSession(session.id, {
        status: "error",
        errorMessage: message,
      });
      if (errored) {
        this.emitChange({ type: "session_updated", session: errored });
      }
      throw new Error(message);
    }

    const previousLiveConn = this.processManager.get(session.id, agentId);
    const existingBinding = this.db.getAgentBinding(session.id, agentId);

    const conn = await this.processManager.acquire(session.id, agentId, command, effectiveCwd);
    this.attachConnectionListeners(conn, session.id, agentId);

    const reusedSameLiveConn = Boolean(previousLiveConn && previousLiveConn === conn);

    if (
      !options.forceReload &&
      warnings.length === 0 &&
      reusedSameLiveConn &&
      existingBinding &&
      this.warmSessions.get(session.id) === agentId
    ) {
      return {
        session,
        conn,
        nativeSessionId: existingBinding,
        resumedVia: "load",
        warnings,
      };
    }

    if (existingBinding) {
      let loaded = false;
      let modes: acp.SessionModeState | null | undefined;
      let configOptions: acp.SessionConfigOption[] | null | undefined;

      if (conn.supportsLoadSession) {
        try {
          const loadRes = await conn.loadSession(existingBinding, effectiveCwd);
          loaded = true;
          modes = loadRes?.modes;
          configOptions = loadRes?.configOptions;
        } catch (err) {
          if (
            !(err instanceof UnsupportedCapabilityError) &&
            !(err instanceof acp.RequestError)
          ) {
            throw err;
          }
        }
      } else if (reusedSameLiveConn && warnings.length === 0 && !options.forceReload) {
        loaded = true;
        modes = conn.getSessionModes(existingBinding);
        configOptions = conn.getSessionConfigOptions(existingBinding);
      }

      if (loaded) {
        await this.syncModeAndModel(
          conn,
          existingBinding,
          session,
          modes,
          configOptions,
          warnings,
        );
        this.warmSessions.set(session.id, agentId);
        this.pendingHandoff.set(session.id, { agentId, isResume: true });
        return {
          session: this.db.getSession(session.id) ?? session,
          conn,
          nativeSessionId: existingBinding,
          resumedVia: "load",
          warnings,
        };
      }

      const created = await conn.newSession(effectiveCwd);
      this.db.setAgentBinding(session.id, agentId, created.sessionId);
      await this.syncModeAndModel(
        conn,
        created.sessionId,
        session,
        created.modes,
        created.configOptions,
        warnings,
      );
      this.warmSessions.set(session.id, agentId);
      this.pendingHandoff.set(session.id, { agentId, isResume: false });

      return {
        session: this.db.getSession(session.id) ?? session,
        conn,
        nativeSessionId: created.sessionId,
        resumedVia: "handoff",
        warnings,
      };
    }

    const created = await conn.newSession(effectiveCwd);
    this.db.setAgentBinding(session.id, agentId, created.sessionId);
    await this.syncModeAndModel(
      conn,
      created.sessionId,
      session,
      created.modes,
      created.configOptions,
      warnings,
    );
    this.warmSessions.set(session.id, agentId);

    const hasTurns = this.db.getTurns(session.id).length > 0;
    if (hasTurns) {
      this.pendingHandoff.set(session.id, { agentId, isResume: false });
    }

    return {
      session: this.db.getSession(session.id) ?? session,
      conn,
      nativeSessionId: created.sessionId,
      resumedVia: hasTurns ? "handoff" : "new",
      warnings,
    };
  }

  private async syncModeAndModel(
    conn: AcpConnection,
    nativeSessionId: string,
    session: Session,
    modes: acp.SessionModeState | null | undefined,
    configOptions: acp.SessionConfigOption[] | null | undefined,
    warnings: string[],
  ): Promise<void> {
    const matchedModeId = resolveSupportedModeId(session.mode, modes?.availableModes);
    if (matchedModeId && modes?.currentModeId !== matchedModeId) {
      await this.runInitialSync(
        session.id,
        session.activeAgentId,
        "mode",
        session.mode,
        warnings,
        () => this.trySetMode(conn, nativeSessionId, session.mode),
      );
    }

    const discoveredModels = conn.getAvailableModels(nativeSessionId);
    if (discoveredModels.length > 0) {
      this.availableModelsByAgent.set(session.activeAgentId, discoveredModels);
      this.db.setAgentModels(session.activeAgentId, discoveredModels);
    }

    const modelOpt = findModelConfigOption(configOptions);
    if (modelOpt) {
      const currentModel = extractCurrentModelValue(configOptions);
      const supportedModels = extractModelOptionValues(modelOpt);
      if (currentModel && (!session.activeModelId || session.activeModelId === "default")) {
        const updated = this.db.updateSession(session.id, { activeModelId: currentModel });
        if (updated) {
          this.emitChange({ type: "session_updated", session: updated });
        }
      } else if (
        session.activeModelId &&
        modelOpt.type === "select" &&
        supportedModels.includes(session.activeModelId) &&
        currentModel !== session.activeModelId
      ) {
        await this.runInitialSync(
          session.id,
          session.activeAgentId,
          "model",
          session.activeModelId,
          warnings,
          () => this.trySetModel(conn, nativeSessionId, session.activeModelId),
        );
      }
    }
  }

  private async runInitialSync(
    sessionId: string,
    agentId: string,
    kind: "mode" | "model",
    value: string,
    warnings: string[],
    apply: () => Promise<void>,
  ): Promise<void> {
    try {
      await apply();
    } catch (err) {
      if (!isInvalidParamsError(err)) {
        throw err;
      }
      const detail = err instanceof Error ? err.message : String(err);
      const warning = `Agent '${agentId}' rejected initial ${kind} '${value}' (${detail}); keeping agent default.`;
      warnings.push(warning);
      this.emitChange({ type: "warning", sessionId, message: warning });
    }
  }

  private getWarmAgentConnection(
    session: Session,
  ): { conn: AcpConnection; nativeSessionId: string } | null {
    const conn = this.processManager.get(session.id, session.activeAgentId);
    const nativeSessionId = this.db.getAgentBinding(session.id, session.activeAgentId);
    if (
      conn &&
      nativeSessionId &&
      this.warmSessions.get(session.id) === session.activeAgentId
    ) {
      return { conn, nativeSessionId };
    }
    return null;
  }

  private async trySetMode(
    conn: AcpConnection,
    nativeSessionId: string,
    mode: ExecutionMode,
  ): Promise<void> {
    try {
      await conn.setMode(nativeSessionId, mode);
    } catch (err) {
      if (!isUnsupportedSetterError(err)) {
        throw err;
      }
    }
  }

  private async trySetModel(
    conn: AcpConnection,
    nativeSessionId: string,
    modelId: string,
  ): Promise<void> {
    try {
      await conn.setModel(nativeSessionId, modelId);
    } catch (err) {
      if (!isUnsupportedSetterError(err)) {
        throw err;
      }
    }
  }

  private attachConnectionListeners(
    conn: AcpConnection,
    sessionId: string,
    agentId: string,
  ): void {
    this.pruneClosedConnections();
    if (this.subscribedConnections.has(conn)) {
      return;
    }

    const unsub = conn.onEvent((event) => {
      this.handleConnectionEvent(sessionId, agentId, conn, event);
    });
    this.subscribedConnections.set(conn, unsub);
  }

  private detachConnectionListeners(conn: AcpConnection): void {
    const unsub = this.subscribedConnections.get(conn);
    if (unsub) {
      unsub();
      this.subscribedConnections.delete(conn);
    }
  }

  private pruneClosedConnections(): void {
    for (const [conn, unsub] of this.subscribedConnections) {
      if (conn.isClosed) {
        unsub();
        this.subscribedConnections.delete(conn);
      }
    }
  }

  private handleConnectionEvent(
    sessionId: string,
    agentId: string,
    conn: AcpConnection,
    event: AcpEvent,
  ): void {
    this.emitChange({ type: "stream", sessionId, event });

    switch (event.type) {
      case "thought_delta": {
        const tracker = this.activeTurnTrackers.get(sessionId);
        if (tracker && tracker.agentId === agentId) {
          const last = tracker.segments[tracker.segments.length - 1];
          if (last && last.type === "thought") {
            last.textParts.push(event.text);
          } else {
            tracker.segments.push({ type: "thought", textParts: [event.text] });
          }
        }
        break;
      }

      case "text_delta": {
        const tracker = this.activeTurnTrackers.get(sessionId);
        if (tracker && tracker.agentId === agentId) {
          tracker.textParts.push(event.text);
          const last = tracker.segments[tracker.segments.length - 1];
          if (last && last.type === "text") {
            last.textParts.push(event.text);
          } else {
            tracker.segments.push({ type: "text", textParts: [event.text] });
          }
        }
        break;
      }

      case "tool_call": {
        const tracker = this.activeTurnTrackers.get(sessionId);
        if (tracker && tracker.agentId === agentId) {
          const copy = { ...event.toolCall };
          tracker.toolCalls.set(event.toolCall.id, copy);
          upsertTrackerToolSegment(tracker.segments, copy);
        }
        break;
      }

      case "tool_call_update": {
        const tracker = this.activeTurnTrackers.get(sessionId);
        if (tracker && tracker.agentId === agentId) {
          const prev = tracker.toolCalls.get(event.toolCallId) ?? {
            id: event.toolCallId,
            title: event.title ?? event.toolCallId,
            status: event.status ?? "in_progress",
          };
          const next: ToolCallRecord = {
            ...prev,
            status: event.status ?? prev.status,
            title: event.title ?? prev.title,
            name: event.name ?? prev.name,
            kind: event.kind ?? prev.kind,
            input: event.input !== undefined ? event.input : prev.input,
            output: event.output ?? prev.output,
            diff: event.diff ?? prev.diff,
            locations: event.locations ?? prev.locations,
          };
          tracker.toolCalls.set(event.toolCallId, next);
          upsertTrackerToolSegment(tracker.segments, next);
        }
        break;
      }

      case "permission_request": {
        const request: PermissionRequest = {
          ...event.request,
          sessionId,
          agentId,
        };
        this.pendingPermissions.set(request.requestId, {
          request,
          connection: conn,
          agentId,
        });
        const updated = this.db.updateSession(sessionId, { status: "needs-approval" });
        this.emitChange({ type: "permission_requested", sessionId, request });
        if (updated) {
          this.emitChange({ type: "session_updated", session: updated });
        }
        break;
      }

      case "session_info_update": {
        const nextTitle = event.title?.trim();
        if (nextTitle && !this.manuallyRenamedSessions.has(sessionId)) {
          const cur = this.db.getSession(sessionId);
          if (cur && (isDefaultSessionTitle(cur.title) || this.autoTitledSessions.has(sessionId))) {
            this.autoTitledSessions.add(sessionId);
            const updated = this.db.updateSession(sessionId, { title: nextTitle });
            if (updated) {
              this.emitChange({ type: "session_updated", session: updated });
            }
          }
        }
        break;
      }

      case "error": {
        if (event.fatal) {
          this.warmSessions.delete(sessionId);
          this.clearSessionPermissions(sessionId, conn);
          this.detachConnectionListeners(conn);
          if (!this.activeTurnTrackers.has(sessionId) && !this.shuttingDown) {
            const errored = this.db.updateSession(sessionId, {
              status: "error",
              errorMessage: event.message,
            });
            if (errored) {
              this.emitChange({ type: "session_updated", session: errored });
            }
          }
        }
        break;
      }

      default:
        break;
    }
  }

  private clearSessionPermissions(sessionId: string, conn?: AcpConnection): void {
    const clearedIds: string[] = [];
    for (const [requestId, entry] of this.pendingPermissions) {
      if (entry.request.sessionId === sessionId && (!conn || entry.connection === conn)) {
        this.pendingPermissions.delete(requestId);
        clearedIds.push(requestId);
      }
    }
    for (const requestId of clearedIds) {
      this.emitChange({
        type: "permission_resolved",
        sessionId,
        requestId,
        decision: "deny",
      });
    }
  }

  private emitChange(event: SessionChangeEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Keep dispatching to remaining listeners if one throws.
      }
    }
  }
}

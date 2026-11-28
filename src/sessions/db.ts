import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AvailableModelInfo,
  ExecutionMode,
  Session,
  SessionStatus,
  ToolCallRecord,
  Turn,
  TurnRole,
  TurnSegment,
} from "../types";

export interface SessionRow {
  id: string;
  title: string;
  status: string;
  mode: string;
  cwd: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  active_agent_id: string;
  active_model_id: string;
  error_message: string | null;
  created_at: number;
  updated_at: number;
}

interface TurnRow {
  id: string;
  session_id: string;
  role: string;
  agent_id: string;
  model_id: string;
  content: string;
  tool_calls: string;
  segments: string | null;
  created_at: number;
}

interface AgentBindingRow {
  session_id: string;
  agent_id: string;
  native_session_id: string;
}

export type SessionUpdatePatch = Partial<
  Pick<
    Session,
    | "title"
    | "status"
    | "mode"
    | "cwd"
    | "worktreePath"
    | "worktreeBranch"
    | "activeAgentId"
    | "activeModelId"
    | "errorMessage"
    | "updatedAt"
  >
>;

export function defaultDbPath(): string {
  return join(homedir(), ".local", "share", "loomx", "loomx.db");
}

function isMemoryDbPath(dbPath: string): boolean {
  return dbPath === ":memory:" || dbPath.startsWith("file::memory:");
}

function parseToolCalls(raw: string): ToolCallRecord[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as ToolCallRecord[]) : [];
  } catch {
    return [];
  }
}

function parseTurnSegments(raw: string | null | undefined): TurnSegment[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) && parsed.length > 0 ? (parsed as TurnSegment[]) : undefined;
  } catch {
    return undefined;
  }
}

function mapSessionRow(row: SessionRow, bindings: Record<string, string>): Session {
  return {
    id: row.id,
    title: row.title,
    status: row.status as SessionStatus,
    mode: row.mode as ExecutionMode,
    cwd: row.cwd,
    worktreePath: row.worktree_path,
    worktreeBranch: row.worktree_branch,
    activeAgentId: row.active_agent_id,
    activeModelId: row.active_model_id,
    agentBindings: { ...bindings },
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapTurnRow(row: TurnRow): Turn {
  const segments = parseTurnSegments(row.segments);
  return {
    id: row.id,
    sessionId: row.session_id,
    role: row.role as TurnRole,
    agentId: row.agent_id,
    modelId: row.model_id,
    content: row.content,
    toolCalls: parseToolCalls(row.tool_calls),
    ...(segments ? { segments } : {}),
    createdAt: row.created_at,
  };
}

/**
 * SQLite-backed canonical store for Loom sessions, turns, and per-agent native session bindings.
 */
export class SessionDb {
  private readonly db: Database;
  private closed = false;

  constructor(dbPath: string = defaultDbPath()) {
    if (!isMemoryDbPath(dbPath)) {
      mkdirSync(dirname(dbPath), { recursive: true });
    }
    this.db = new Database(dbPath, { create: true });
    this.db.exec("PRAGMA foreign_keys = ON;");
    if (!isMemoryDbPath(dbPath)) {
      this.db.exec("PRAGMA journal_mode = WAL;");
    }
    this.initSchema();
  }

  /**
   * Persists a new session and any initial agent bindings.
   */
  createSession(session: Session): Session {
    const insertSession = this.db.query(
      `INSERT INTO sessions (
        id, title, status, mode, cwd, worktree_path, worktree_branch,
        active_agent_id, active_model_id, error_message, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertBinding = this.db.query(
      `INSERT INTO agent_bindings (session_id, agent_id, native_session_id)
       VALUES (?, ?, ?)
       ON CONFLICT(session_id, agent_id) DO UPDATE SET native_session_id = excluded.native_session_id`,
    );

    const tx = this.db.transaction((s: Session) => {
      insertSession.run(
        s.id,
        s.title,
        s.status,
        s.mode,
        s.cwd,
        s.worktreePath,
        s.worktreeBranch,
        s.activeAgentId,
        s.activeModelId,
        s.errorMessage,
        s.createdAt,
        s.updatedAt,
      );
      for (const [agentId, nativeSessionId] of Object.entries(s.agentBindings)) {
        insertBinding.run(s.id, agentId, nativeSessionId);
      }
    });

    tx(session);
    return this.getSession(session.id)!;
  }

  /**
   * Returns a single persisted session with its `agentBindings`, or `null` if missing.
   */
  getSession(sessionId: string): Session | null {
    const row = this.db
      .query<SessionRow, [string]>(`SELECT * FROM sessions WHERE id = ?`)
      .get(sessionId);
    if (!row) {
      return null;
    }
    return mapSessionRow(row, this.getAgentBindings(sessionId));
  }

  /**
   * Lists all persisted sessions ordered by most recently updated first.
   */
  listSessions(): Session[] {
    const rows = this.db
      .query<SessionRow, []>(`SELECT * FROM sessions ORDER BY updated_at DESC, rowid DESC`)
      .all();
    if (rows.length === 0) {
      return [];
    }

    const bindingRows = this.db
      .query<AgentBindingRow, []>(`SELECT session_id, agent_id, native_session_id FROM agent_bindings`)
      .all();
    const bindingsBySession = new Map<string, Record<string, string>>();
    for (const binding of bindingRows) {
      let map = bindingsBySession.get(binding.session_id);
      if (!map) {
        map = {};
        bindingsBySession.set(binding.session_id, map);
      }
      map[binding.agent_id] = binding.native_session_id;
    }

    return rows.map((row) => mapSessionRow(row, bindingsBySession.get(row.id) ?? {}));
  }

  /**
   * Applies partial updates to a session row and returns the refreshed `Session`.
   */
  updateSession(sessionId: string, patch: SessionUpdatePatch): Session | null {
    const assignments: string[] = [];
    const values: Array<string | number | null> = [];

    const setField = (column: string, value: string | number | null | undefined) => {
      if (value !== undefined) {
        assignments.push(`${column} = ?`);
        values.push(value);
      }
    };

    setField("title", patch.title);
    setField("status", patch.status);
    setField("mode", patch.mode);
    setField("cwd", patch.cwd);
    setField("worktree_path", patch.worktreePath);
    setField("worktree_branch", patch.worktreeBranch);
    setField("active_agent_id", patch.activeAgentId);
    setField("active_model_id", patch.activeModelId);
    setField("error_message", patch.errorMessage);
    setField("updated_at", patch.updatedAt ?? Date.now());

    values.push(sessionId);
    const result = this.db
      .query(`UPDATE sessions SET ${assignments.join(", ")} WHERE id = ?`)
      .run(...values);
    if (result.changes === 0) {
      return null;
    }
    return this.getSession(sessionId);
  }

  /**
   * Resets any orphaned in-flight session statuses (`running` or `needs-approval`) from a
   * previous process back to `idle` so restarted services do not remain wedged.
   */
  resetOrphanedStatuses(): number {
    const result = this.db
      .query(
        `UPDATE sessions
         SET status = 'idle', error_message = NULL, updated_at = ?
         WHERE status IN ('running', 'needs-approval')`,
      )
      .run(Date.now());
    return result.changes;
  }

  /**
   * Deletes a session and cascades to its turns and agent bindings.
   */
  deleteSession(sessionId: string): boolean {
    const result = this.db.query(`DELETE FROM sessions WHERE id = ?`).run(sessionId);
    return result.changes > 0;
  }

  /**
   * Appends a turn to the canonical session thread and refreshes session `updatedAt`.
   */
  addTurn(turn: Turn): Turn {
    const insertTurn = this.db.query(
      `INSERT INTO turns (id, session_id, role, agent_id, model_id, content, tool_calls, segments, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const touchSession = this.db.query(
      `UPDATE sessions SET updated_at = MAX(updated_at, ?) WHERE id = ?`,
    );

    const tx = this.db.transaction((t: Turn) => {
      insertTurn.run(
        t.id,
        t.sessionId,
        t.role,
        t.agentId,
        t.modelId,
        t.content,
        JSON.stringify(t.toolCalls),
        t.segments ? JSON.stringify(t.segments) : null,
        t.createdAt,
      );
      touchSession.run(t.createdAt, t.sessionId);
    });

    tx(turn);
    return {
      ...turn,
      toolCalls: turn.toolCalls.map((tc) => ({ ...tc })),
      ...(turn.segments ? { segments: turn.segments.map((s) => ({ ...s })) } : {}),
    };
  }

  /**
   * Returns all turns for `sessionId` in chronological insertion order.
   */
  getTurns(sessionId: string): Turn[] {
    const rows = this.db
      .query<TurnRow, [string]>(
        `SELECT id, session_id, role, agent_id, model_id, content, tool_calls, segments, created_at
         FROM turns
         WHERE session_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(sessionId);
    return rows.map(mapTurnRow);
  }

  /**
   * Upserts the native ACP session ID bound to `(sessionId, agentId)`.
   */
  setAgentBinding(sessionId: string, agentId: string, nativeSessionId: string): void {
    this.db
      .query(
        `INSERT INTO agent_bindings (session_id, agent_id, native_session_id)
         VALUES (?, ?, ?)
         ON CONFLICT(session_id, agent_id) DO UPDATE SET native_session_id = excluded.native_session_id`,
      )
      .run(sessionId, agentId, nativeSessionId);
    this.db.query(`UPDATE sessions SET updated_at = ? WHERE id = ?`).run(Date.now(), sessionId);
  }

  /**
   * Retrieves the native ACP session ID for `(sessionId, agentId)`, if bound.
   */
  getAgentBinding(sessionId: string, agentId: string): string | null {
    const row = this.db
      .query<{ native_session_id: string }, [string, string]>(
        `SELECT native_session_id FROM agent_bindings WHERE session_id = ? AND agent_id = ?`,
      )
      .get(sessionId, agentId);
    return row ? row.native_session_id : null;
  }

  /**
   * Returns all `agentId -> nativeSessionId` bindings for `sessionId`.
   */
  getAgentBindings(sessionId: string): Record<string, string> {
    const rows = this.db
      .query<{ agent_id: string; native_session_id: string }, [string]>(
        `SELECT agent_id, native_session_id FROM agent_bindings WHERE session_id = ?`,
      )
      .all(sessionId);
    const bindings: Record<string, string> = {};
    for (const row of rows) {
      bindings[row.agent_id] = row.native_session_id;
    }
    return bindings;
  }

  /**
   * Closes the underlying SQLite database handle.
   */
  close(): void {
    if (this.closed) {
      return;
    }
    this.closed = true;
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        status TEXT NOT NULL,
        mode TEXT NOT NULL,
        cwd TEXT NOT NULL,
        worktree_path TEXT,
        worktree_branch TEXT,
        active_agent_id TEXT NOT NULL,
        active_model_id TEXT NOT NULL,
        error_message TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        role TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        content TEXT NOT NULL,
        tool_calls TEXT NOT NULL DEFAULT '[]',
        segments TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_bindings (
        session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
        agent_id TEXT NOT NULL,
        native_session_id TEXT NOT NULL,
        PRIMARY KEY (session_id, agent_id)
      );

      CREATE TABLE IF NOT EXISTS agent_models (
        agent_id TEXT PRIMARY KEY,
        models_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_turns_session_created ON turns(session_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);
    `);

    const cols = this.db
      .query<{ name: string }, []>(`PRAGMA table_info(turns)`)
      .all();
    if (!cols.some((c) => c.name === "segments")) {
      this.db.exec(`ALTER TABLE turns ADD COLUMN segments TEXT;`);
    }
  }

  /**
   * Returns cached `AvailableModelInfo[]` for `agentId`, or `[]` if none stored.
   */
  getAgentModels(agentId: string): AvailableModelInfo[] {
    const row = this.db
      .query<{ models_json: string }, [string]>(
        `SELECT models_json FROM agent_models WHERE agent_id = ?`,
      )
      .get(agentId);
    if (!row) {
      return [];
    }
    try {
      const parsed: unknown = JSON.parse(row.models_json);
      return Array.isArray(parsed) ? (parsed as AvailableModelInfo[]) : [];
    } catch {
      return [];
    }
  }

  /**
   * Persists discovered `AvailableModelInfo[]` for `agentId` for instant startup `/model` lookups.
   */
  setAgentModels(agentId: string, models: AvailableModelInfo[]): void {
    this.db
      .query(
        `INSERT INTO agent_models (agent_id, models_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(agent_id) DO UPDATE SET
           models_json = excluded.models_json,
           updated_at = excluded.updated_at`,
      )
      .run(agentId, JSON.stringify(models), Date.now());
  }
}

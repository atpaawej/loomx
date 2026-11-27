import type * as acp from "@agentclientprotocol/sdk";
import { AcpConnection } from "./client";

export interface ProcessManagerOptions {
  clientInfo?: acp.Implementation;
  env?: Record<string, string | undefined>;
}

export interface AcquireProcessOptions {
  env?: Record<string, string | undefined>;
}

interface ManagedProcessEntry {
  command: string[];
  cwd: string;
  connection: AcpConnection;
  prevClose?: Promise<void>;
  ready: Promise<AcpConnection>;
  released: boolean;
}

function commandsEqual(a: string[], b: string[]): boolean {
  if (a.length !== b.length) {
    return false;
  }
  return a.every((part, idx) => part === b[idx]);
}

/**
 * Supervises live `(sessionId, agentId)` ACP child processes across sessions.
 */
export class ProcessManager {
  private readonly options: ProcessManagerOptions;
  private readonly sessions = new Map<string, Map<string, ManagedProcessEntry>>();

  constructor(options: ProcessManagerOptions = {}) {
    this.options = options;
  }

  /**
   * Acquires an initialized `AcpConnection` for `(sessionId, agentId)`, spawning and
   * caching it when no live matching connection exists.
   */
  async acquire(
    sessionId: string,
    agentId: string,
    command: string[],
    cwd: string,
    acquireOptions?: AcquireProcessOptions,
  ): Promise<AcpConnection> {
    if (command.length === 0) {
      throw new Error(`Cannot acquire ACP process for '${agentId}': command is empty`);
    }

    let agentMap = this.sessions.get(sessionId);
    if (!agentMap) {
      agentMap = new Map();
      this.sessions.set(sessionId, agentMap);
    }

    const existing = agentMap.get(agentId);
    let prevToClose: AcpConnection | undefined;
    if (existing && !existing.released && !existing.connection.isClosed) {
      if (existing.cwd === cwd && commandsEqual(existing.command, command)) {
        return existing.ready;
      }
      // Mark for replacement synchronously before any await so concurrent acquires share the new entry.
      existing.released = true;
      agentMap.delete(agentId);
      prevToClose = existing.connection;
    } else if (existing) {
      agentMap.delete(agentId);
    }

    const mergedEnv =
      this.options.env || acquireOptions?.env
        ? { ...this.options.env, ...acquireOptions?.env }
        : undefined;

    let entry: ManagedProcessEntry;
    const connection = new AcpConnection({
      command: [...command],
      cwd,
      sessionId,
      agentId,
      env: mergedEnv,
      clientInfo: this.options.clientInfo,
      onExit: () => {
        const currentSession = this.sessions.get(sessionId);
        if (currentSession?.get(agentId) === entry) {
          currentSession.delete(agentId);
          if (currentSession.size === 0) {
            this.sessions.delete(sessionId);
          }
        }
      },
    });

    const prevClose = prevToClose?.close();
    entry = {
      command: [...command],
      cwd,
      connection,
      prevClose,
      ready: Promise.resolve(connection),
      released: false,
    };
    agentMap.set(agentId, entry);

    entry.ready = (async () => {
      if (prevClose) {
        await prevClose;
      }
      if (entry.released) {
        throw new Error(
          `ACP connection for (${sessionId}, ${agentId}) was released before initialization`,
        );
      }
      await connection.initialize();
      if (entry.released) {
        await connection.close();
        throw new Error(
          `ACP connection for (${sessionId}, ${agentId}) was released during initialization`,
        );
      }
      return connection;
    })().catch(async (err) => {
      const currentSession = this.sessions.get(sessionId);
      if (currentSession?.get(agentId) === entry) {
        currentSession.delete(agentId);
        if (currentSession.size === 0) {
          this.sessions.delete(sessionId);
        }
      }
      await connection.close();
      throw err;
    });

    return entry.ready;
  }

  /**
   * Returns an active, non-closed `AcpConnection` for `(sessionId, agentId)` if present.
   */
  get(sessionId: string, agentId: string): AcpConnection | undefined {
    const agentMap = this.sessions.get(sessionId);
    const entry = agentMap?.get(agentId);
    if (!entry) {
      return undefined;
    }
    if (entry.released || entry.connection.isClosed) {
      agentMap?.delete(agentId);
      if (agentMap && agentMap.size === 0) {
        this.sessions.delete(sessionId);
      }
      return undefined;
    }
    return entry.connection;
  }

  /**
   * Closes and removes all ACP child processes belonging to `sessionId`.
   */
  async releaseSession(sessionId: string): Promise<void> {
    const agentMap = this.sessions.get(sessionId);
    if (!agentMap) {
      return;
    }
    this.sessions.delete(sessionId);

    const entries = [...agentMap.values()];
    for (const entry of entries) {
      entry.released = true;
    }
    await Promise.allSettled(
      entries.flatMap((entry) => [
        entry.prevClose ?? Promise.resolve(),
        entry.connection.close(),
      ]),
    );
  }

  /**
   * Closes and removes all supervised ACP child processes across all sessions.
   */
  async shutdownAll(): Promise<void> {
    const entries: ManagedProcessEntry[] = [];
    for (const agentMap of this.sessions.values()) {
      for (const entry of agentMap.values()) {
        entry.released = true;
        entries.push(entry);
      }
    }
    this.sessions.clear();
    await Promise.allSettled(
      entries.flatMap((entry) => [
        entry.prevClose ?? Promise.resolve(),
        entry.connection.close(),
      ]),
    );
  }
}

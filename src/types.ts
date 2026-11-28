export type SessionStatus = "idle" | "running" | "needs-approval" | "error";

export type ExecutionMode = "ask" | "accept-edits" | "auto" | "plan";

export type PermissionDecision = "allow-once" | "allow-session" | "deny";

export interface AgentConfig {
  id: string;
  name: string;
  command?: string[];
  requiresBinary?: string;
  acpBinary?: string;
  acpPackage?: string;
  models: string[];
  defaultModel?: string;
  installHint?: string;
  description?: string;
}

export interface AvailableModelInfo {
  id: string;
  name: string;
  description?: string;
  group?: string;
}

export interface Session {
  id: string;
  title: string;
  status: SessionStatus;
  mode: ExecutionMode;
  cwd: string;
  worktreePath: string | null;
  worktreeBranch: string | null;
  activeAgentId: string;
  activeModelId: string;
  agentBindings: Record<string, string>;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CreateSessionInput {
  id: string;
  title: string;
  cwd: string;
  activeAgentId: string;
  activeModelId: string;
  mode?: ExecutionMode;
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  agentBindings?: Record<string, string>;
  createdAt?: number;
}

export function createInitialSession(input: CreateSessionInput): Session {
  const now = input.createdAt ?? Date.now();
  return {
    id: input.id,
    title: input.title,
    status: "idle",
    mode: input.mode ?? "ask",
    cwd: input.cwd,
    worktreePath: input.worktreePath ?? null,
    worktreeBranch: input.worktreeBranch ?? null,
    activeAgentId: input.activeAgentId,
    activeModelId: input.activeModelId,
    agentBindings: { ...(input.agentBindings ?? {}) },
    errorMessage: null,
    createdAt: now,
    updatedAt: now,
  };
}

export type ToolCallStatus = "pending" | "in_progress" | "completed" | "failed";

export interface ToolCallRecord {
  id: string;
  title: string;
  name?: string;
  kind?: string;
  status: ToolCallStatus;
  input?: unknown;
  output?: string;
  diff?: string;
  locations?: string[];
}

export type TurnRole = "user" | "assistant" | "system";

export type TurnSegment =
  | { type: "thought"; text: string }
  | { type: "text"; text: string }
  | { type: "tools"; toolCalls: ToolCallRecord[] };

export interface Turn {
  id: string;
  sessionId: string;
  role: TurnRole;
  agentId: string;
  modelId: string;
  content: string;
  toolCalls: ToolCallRecord[];
  segments?: TurnSegment[];
  createdAt: number;
}

export interface PermissionRequest {
  requestId: string;
  sessionId: string;
  agentId: string;
  toolCallId?: string;
  toolName: string;
  title?: string;
  description?: string;
  command?: string;
  paths?: string[];
  raw?: unknown;
  createdAt: number;
}

export type AcpEvent =
  | {
      type: "text_delta";
      sessionId?: string;
      text: string;
    }
  | {
      type: "thought_delta";
      sessionId?: string;
      text: string;
    }
  | {
      type: "tool_call";
      sessionId?: string;
      toolCall: ToolCallRecord;
    }
  | {
      type: "tool_call_update";
      sessionId?: string;
      toolCallId: string;
      status?: ToolCallStatus;
      title?: string;
      name?: string;
      kind?: string;
      input?: unknown;
      output?: string;
      diff?: string;
      locations?: string[];
    }
  | {
      type: "permission_request";
      sessionId?: string;
      request: PermissionRequest;
    }
  | {
      type: "turn_done";
      sessionId?: string;
      stopReason?: string;
    }
  | {
      type: "session_info_update";
      sessionId?: string;
      title?: string;
      updatedAt?: string;
    }
  | {
      type: "error";
      sessionId?: string;
      message: string;
      code?: number;
      fatal?: boolean;
    };

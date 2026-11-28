import * as acp from "@agentclientprotocol/sdk";
import type { FileSink, Subprocess } from "bun";
import type {
  AcpEvent,
  AvailableModelInfo,
  ExecutionMode,
  PermissionDecision,
  PermissionRequest,
  ToolCallRecord,
} from "../types";

const MAX_STDERR_CHARS = 8192;
const EXIT_STDERR_GRACE_MS = 50;
const PROMPT_EXIT_WAIT_MS = 250;
const CLOSE_GRACE_MS = 500;

export class UnsupportedCapabilityError extends Error {
  readonly capability: string;

  constructor(capability: string, message?: string) {
    super(message ?? `Agent does not support required capability '${capability}'`);
    this.name = "UnsupportedCapabilityError";
    this.capability = capability;
  }
}

export interface AcpConnectionOptions {
  command: string[];
  cwd: string;
  sessionId?: string;
  agentId?: string;
  env?: Record<string, string | undefined>;
  clientInfo?: acp.Implementation;
  onExit?: (info: { code: number | null; signal: NodeJS.Signals | number | null }) => void;
}

interface PendingPermission {
  nativeSessionId: string;
  options: acp.PermissionOption[];
  resolve: (response: acp.RequestPermissionResponse) => void;
}

interface SessionState {
  modes?: acp.SessionModeState | null;
  configOptions?: acp.SessionConfigOption[] | null;
  modelConfigId?: string;
  availableModels?: AvailableModelInfo[];
}

type SpawnedProcess = Subprocess<"pipe", "pipe", "pipe">;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function raceWithTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), ms);
      }),
    ]);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

function writableFromFileSink(sink: FileSink): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      await sink.write(chunk);
      await sink.flush();
    },
    async close() {
      try {
        await sink.end();
      } catch {
        // Child stdin may already be closed when shutting down.
      }
    },
    abort() {
      try {
        sink.end();
      } catch {
        // Ignore errors when aborting an already-closed pipe.
      }
    },
  });
}

function formatDiffBlock(diff: acp.Diff): string {
  const lines: string[] = [`--- ${diff.path}`, `+++ ${diff.path}`];
  if (diff.oldText !== undefined && diff.oldText !== null) {
    for (const line of diff.oldText.split("\n")) {
      lines.push(`-${line}`);
    }
  }
  for (const line of diff.newText.split("\n")) {
    lines.push(`+${line}`);
  }
  return lines.join("\n");
}

function extractToolCallDetails(
  content?: acp.ToolCallContent[] | null,
  rawOutput?: unknown,
): { output?: string; diff?: string } {
  const outputParts: string[] = [];
  const diffParts: string[] = [];

  if (Array.isArray(content)) {
    for (const item of content) {
      if (item.type === "content" && item.content.type === "text") {
        outputParts.push(item.content.text);
      } else if (item.type === "diff") {
        diffParts.push(formatDiffBlock(item));
      } else if (item.type === "terminal" && item.terminalId) {
        outputParts.push(`terminal:${item.terminalId}`);
      } else if (item.type === "session" && item.sessionId) {
        outputParts.push(`session:${item.sessionId}`);
      }
    }
  }

  let output: string | undefined;
  if (outputParts.length > 0) {
    output = outputParts.join("\n");
  } else if (rawOutput !== undefined && rawOutput !== null) {
    output = typeof rawOutput === "string" ? rawOutput : JSON.stringify(rawOutput, null, 2);
  }

  const diff = diffParts.length > 0 ? diffParts.join("\n\n") : undefined;
  return { output, diff };
}

function selectPermissionOutcome(
  options: acp.PermissionOption[],
  decision: PermissionDecision,
): acp.RequestPermissionOutcome {
  if (decision === "deny") {
    const rejectOption =
      options.find((opt) => opt.kind === "reject_once") ??
      options.find((opt) => opt.kind === "reject_always") ??
      options.find((opt) => /reject|deny|cancel/i.test(`${opt.optionId} ${opt.name}`));
    return rejectOption
      ? { outcome: "selected", optionId: rejectOption.optionId }
      : { outcome: "cancelled" };
  }

  const selected =
    decision === "allow-session"
      ? (options.find((opt) => opt.kind === "allow_always") ??
        options.find((opt) => opt.kind === "allow_once"))
      : options.find((opt) => opt.kind === "allow_once");

  if (!selected) {
    throw new Error(`No matching permission option for decision '${decision}'`);
  }

  return { outcome: "selected", optionId: selected.optionId };
}

/**
 * Finds the agent-advertised mode id matching Loom's `ExecutionMode` (exact or normalized),
 * returning `undefined` when `availableModes` does not list a matching mode.
 */
export function resolveSupportedModeId(
  mode: ExecutionMode,
  availableModes?: readonly acp.SessionMode[] | null,
): string | undefined {
  if (!availableModes || availableModes.length === 0) {
    return undefined;
  }
  const exact = availableModes.find((m) => m.id === mode);
  if (exact) {
    return exact.id;
  }
  const normalizedTarget = mode.toLowerCase().replace(/[_-]/g, "");
  const fuzzy = availableModes.find(
    (m) => m.id.toLowerCase().replace(/[_-]/g, "") === normalizedTarget,
  );
  return fuzzy?.id;
}

function resolveModeId(
  mode: ExecutionMode,
  availableModes?: readonly acp.SessionMode[] | null,
): string {
  return resolveSupportedModeId(mode, availableModes) ?? mode;
}

/**
 * Finds the session config option controlling model selection, if advertised by the agent.
 */
export function findModelConfigOption(
  configOptions?: readonly acp.SessionConfigOption[] | null,
): acp.SessionConfigOption | undefined {
  if (!Array.isArray(configOptions)) {
    return undefined;
  }
  return (
    configOptions.find((opt) => opt.category === "model") ??
    configOptions.find((opt) => opt.id === "model")
  );
}

/**
 * Extracts selectable model value ids from a model `SessionConfigOption`.
 */
export function extractModelOptionValues(modelOpt: acp.SessionConfigOption): string[] {
  if (modelOpt.type !== "select" || !Array.isArray(modelOpt.options)) {
    return [];
  }
  const values: string[] = [];
  for (const item of modelOpt.options) {
    if ("options" in item && Array.isArray(item.options)) {
      for (const nested of item.options) {
        if (typeof nested.value === "string") {
          values.push(nested.value);
        }
      }
    } else if ("value" in item && typeof item.value === "string") {
      values.push(item.value);
    }
  }
  return values;
}

/**
 * Extracts the currently selected model value from `configOptions`, if present.
 */
export function extractCurrentModelValue(
  configOptions?: readonly acp.SessionConfigOption[] | null,
): string | undefined {
  const modelOpt = findModelConfigOption(configOptions);
  if (!modelOpt) {
    return undefined;
  }
  if ("currentValue" in modelOpt && typeof modelOpt.currentValue === "string") {
    return modelOpt.currentValue;
  }
  return undefined;
}

/**
 * Extracts structured available models from `configOptions` (or legacy `models.availableModels`).
 */
export function extractAvailableModels(
  configOptions?: readonly acp.SessionConfigOption[] | null,
  rawResponse?: unknown,
): AvailableModelInfo[] {
  const modelOpt = findModelConfigOption(configOptions);
  if (modelOpt && modelOpt.type === "select" && Array.isArray(modelOpt.options)) {
    const models: AvailableModelInfo[] = [];
    for (const item of modelOpt.options) {
      if ("options" in item && Array.isArray(item.options)) {
        const groupName = typeof item.name === "string" ? item.name : undefined;
        for (const nested of item.options) {
          if (typeof nested.value === "string") {
            models.push({
              id: nested.value,
              name: typeof nested.name === "string" ? nested.name : nested.value,
              description: typeof nested.description === "string" ? nested.description : undefined,
              group: groupName,
            });
          }
        }
      } else if ("value" in item && typeof item.value === "string") {
        models.push({
          id: item.value,
          name: typeof item.name === "string" ? item.name : item.value,
          description: typeof item.description === "string" ? item.description : undefined,
        });
      }
    }
    if (models.length > 0) {
      return models;
    }
  }

  // Fallback for legacy v1 agents returning `response.models.availableModels`.
  if (isRecord(rawResponse) && isRecord(rawResponse.models)) {
    const legacy = rawResponse.models.availableModels;
    if (Array.isArray(legacy)) {
      const models: AvailableModelInfo[] = [];
      for (const entry of legacy) {
        if (isRecord(entry) && typeof entry.modelId === "string") {
          models.push({
            id: entry.modelId,
            name: typeof entry.name === "string" ? entry.name : entry.modelId,
            description: typeof entry.description === "string" ? entry.description : undefined,
          });
        }
      }
      return models;
    }
  }

  return [];
}

function extractModelConfigId(
  configOptions?: readonly acp.SessionConfigOption[] | null,
): string | undefined {
  return findModelConfigOption(configOptions)?.id;
}

/**
 * Manages a single stdio ACP JSON-RPC connection to a spawned agent child process.
 */
export class AcpConnection {
  readonly options: AcpConnectionOptions;

  public supportsLoadSession = false;
  public agentCapabilities: acp.AgentCapabilities | undefined;

  private proc: SpawnedProcess | undefined;
  private sdkConnection: acp.ClientConnection | undefined;
  private initializePromise: Promise<acp.InitializeResponse> | undefined;
  private initializedResponse: acp.InitializeResponse | undefined;

  private listeners = new Set<(event: AcpEvent) => void>();
  private pendingPermissions = new Map<string, PendingPermission>();
  private sessionStates = new Map<string, SessionState>();
  private activePrompts = new Map<string, string>();

  private stderrBuffer = "";
  private stderrTask: Promise<void> | undefined;
  private exitHandledPromise: Promise<void> | undefined;
  private exitError: { message: string; code?: number } | undefined;

  private closing = false;
  private exited = false;
  private emittedFatalError = false;
  private closePromise: Promise<void> | undefined;

  constructor(options: AcpConnectionOptions) {
    this.options = options;
  }

  get isClosed(): boolean {
    return this.closing || this.exited;
  }

  /**
   * Registers an event listener for streamed ACP events and returns an unsubscribe function.
   */
  onEvent(cb: (event: AcpEvent) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  /**
   * Spawns the ACP child process if needed and performs the ACP `initialize` handshake.
   */
  async initialize(): Promise<acp.InitializeResponse> {
    if (this.initializedResponse && !this.isClosed) {
      return this.initializedResponse;
    }
    if (this.isClosed) {
      throw new Error(this.exitError?.message ?? "ACP connection is closed");
    }
    if (this.initializePromise) {
      return this.initializePromise;
    }

    this.initializePromise = this.startAndInitialize();
    try {
      const response = await this.initializePromise;
      this.initializedResponse = response;
      return response;
    } catch (err) {
      this.initializePromise = undefined;
      throw err;
    }
  }

  /**
   * Returns the latest recorded mode state for `nativeSessionId`, if any.
   */
  getSessionModes(nativeSessionId: string): acp.SessionModeState | null | undefined {
    return this.sessionStates.get(nativeSessionId)?.modes;
  }

  /**
   * Returns the latest recorded config options for `nativeSessionId`, if any.
   */
  getSessionConfigOptions(nativeSessionId: string): acp.SessionConfigOption[] | null | undefined {
    return this.sessionStates.get(nativeSessionId)?.configOptions;
  }

  /**
   * Returns the available models discovered from the ACP agent for `nativeSessionId`.
   */
  getAvailableModels(nativeSessionId: string): AvailableModelInfo[] {
    return this.sessionStates.get(nativeSessionId)?.availableModels ?? [];
  }

  /**
   * Starts a new ACP session in `cwd`.
   */
  async newSession(cwd: string): Promise<acp.NewSessionResponse> {
    const agent = this.requireAgentContext();
    const response = await agent.request(acp.methods.agent.session.new, {
      cwd,
      mcpServers: [],
    });
    this.recordSessionState(response.sessionId, response.modes, response.configOptions, response);
    return response;
  }

  /**
   * Loads a previously created native ACP session when supported by the agent.
   */
  async loadSession(nativeSessionId: string, cwd: string): Promise<acp.LoadSessionResponse> {
    const agent = this.requireAgentContext();
    if (!this.supportsLoadSession) {
      throw new UnsupportedCapabilityError(
        "loadSession",
        `Agent '${this.options.agentId ?? "unknown"}' does not support ACP session/load (loadSession capability is false)`,
      );
    }
    const response = await agent.request(acp.methods.agent.session.load, {
      sessionId: nativeSessionId,
      cwd,
      mcpServers: [],
    });
    this.recordSessionState(nativeSessionId, response?.modes, response?.configOptions, response);
    return response;
  }

  /**
   * Sends a user text prompt to `nativeSessionId` and awaits turn completion.
   */
  async prompt(nativeSessionId: string, text: string): Promise<acp.PromptResponse> {
    const agent = this.requireAgentContext();
    const promptId = crypto.randomUUID();
    this.activePrompts.set(promptId, nativeSessionId);

    try {
      const response = await agent.request(acp.methods.agent.session.prompt, {
        sessionId: nativeSessionId,
        prompt: [{ type: "text", text }],
      });
      this.emit({
        type: "turn_done",
        sessionId: this.resolveEventSessionId(nativeSessionId),
        stopReason: response.stopReason,
      });
      return response;
    } catch (err) {
      if (this.closing) {
        throw err;
      }
      if (err instanceof acp.RequestError) {
        this.emit({
          type: "error",
          sessionId: this.resolveEventSessionId(nativeSessionId),
          message: err.message,
          code: err.code,
          fatal: false,
        });
        throw err;
      }

      if (this.exitHandledPromise) {
        await raceWithTimeout(this.exitHandledPromise, PROMPT_EXIT_WAIT_MS);
      }

      const errorMessage =
        this.exitError?.message ?? (err instanceof Error ? err.message : String(err));
      const errorCode = this.exitError?.code;

      if (!this.emittedFatalError) {
        this.emittedFatalError = true;
        this.emit({
          type: "error",
          sessionId: this.resolveEventSessionId(nativeSessionId),
          message: errorMessage,
          code: errorCode,
          fatal: true,
        });
      }

      throw new Error(errorMessage);
    } finally {
      this.activePrompts.delete(promptId);
    }
  }

  /**
   * Cancels the currently active turn for `nativeSessionId`.
   */
  async cancel(nativeSessionId: string): Promise<void> {
    const agent = this.requireAgentContext();
    this.cancelPendingPermissions(nativeSessionId);
    await agent.notify(acp.methods.agent.session.cancel, {
      sessionId: nativeSessionId,
    });
  }

  /**
   * Updates the execution mode for `nativeSessionId`.
   */
  async setMode(
    nativeSessionId: string,
    mode: ExecutionMode,
  ): Promise<acp.SetSessionModeResponse | void> {
    const agent = this.requireAgentContext();
    const state = this.sessionStates.get(nativeSessionId);
    const modeId = resolveModeId(mode, state?.modes?.availableModes);
    const response = await agent.request(acp.methods.agent.session.setMode, {
      sessionId: nativeSessionId,
      modeId,
    });
    if (state?.modes) {
      this.recordSessionState(
        nativeSessionId,
        { ...state.modes, currentModeId: modeId },
        undefined,
      );
    }
    return response;
  }

  /**
   * Switches the active model for `nativeSessionId`.
   */
  async setModel(
    nativeSessionId: string,
    modelId: string,
  ): Promise<acp.SetSessionConfigOptionResponse | void> {
    const agent = this.requireAgentContext();
    const configId = this.sessionStates.get(nativeSessionId)?.modelConfigId ?? "model";

    try {
      const response = await agent.request(acp.methods.agent.session.setConfigOption, {
        sessionId: nativeSessionId,
        configId,
        value: modelId,
      });
      this.recordSessionState(nativeSessionId, undefined, response.configOptions);
      return response;
    } catch (err) {
      if (err instanceof acp.RequestError && err.code === -32601) {
        await agent.request("session/set_model", {
          sessionId: nativeSessionId,
          modelId,
        });
        return;
      }
      throw err;
    }
  }

  /**
   * Responds to a pending `session/request_permission` prompt from the agent.
   */
  async replyPermission(requestId: string, decision: PermissionDecision): Promise<void> {
    const pending = this.pendingPermissions.get(requestId);
    if (!pending) {
      throw new Error(`No pending permission request with id '${requestId}'`);
    }
    const outcome = selectPermissionOutcome(pending.options, decision);
    this.pendingPermissions.delete(requestId);
    pending.resolve({ outcome });
  }

  /**
   * Closes the ACP connection and terminates the child process cleanly.
   */
  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }

    this.closing = true;
    this.closePromise = this.performClose();
    return this.closePromise;
  }

  private async performClose(): Promise<void> {
    this.cancelPendingPermissions();
    this.sdkConnection?.close(new Error("ACP connection closed"));

    const proc = this.proc;
    if (!proc) {
      return;
    }

    try {
      await proc.stdin.end();
    } catch {
      // Ignore if stdin pipe is already closed.
    }

    if (!this.exited) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // Ignore if process already exited.
      }

      const exitedGracefully = await raceWithTimeout(
        proc.exited.then(() => true),
        CLOSE_GRACE_MS,
      );

      if (!exitedGracefully && !this.exited) {
        try {
          proc.kill("SIGKILL");
        } catch {
          // Ignore if process exited between checks.
        }
      }
    }

    await Promise.allSettled([
      proc.exited,
      this.stderrTask ? raceWithTimeout(this.stderrTask, EXIT_STDERR_GRACE_MS) : Promise.resolve(),
    ]);
  }

  private async startAndInitialize(): Promise<acp.InitializeResponse> {
    if (this.options.command.length === 0) {
      throw new Error("Cannot spawn ACP agent with an empty command");
    }

    const env = this.options.env ? { ...process.env, ...this.options.env } : process.env;
    const proc = Bun.spawn(this.options.command, {
      cwd: this.options.cwd,
      env,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });
    this.proc = proc;
    this.stderrTask = this.consumeStderr(proc.stderr);
    this.exitHandledPromise = this.watchProcessExit(proc);

    const stream = acp.ndJsonStream(writableFromFileSink(proc.stdin), proc.stdout);
    const clientApp = acp
      .client({ name: "loomx-acp-client" })
      .onNotification(acp.methods.client.session.update, ({ params }) => {
        this.handleSessionUpdate(params);
      })
      .onRequest(acp.methods.client.session.requestPermission, ({ params, signal }) => {
        return this.handlePermissionRequest(params, signal);
      });

    this.sdkConnection = clientApp.connect(stream);

    if (this.closing) {
      await this.close();
      throw new Error("ACP connection closed during startup");
    }

    try {
      const response = await this.sdkConnection.agent.request(acp.methods.agent.initialize, {
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: {
          fs: {
            readTextFile: false,
            writeTextFile: false,
          },
          terminal: false,
        },
        clientInfo: this.options.clientInfo ?? {
          name: "loomx",
          title: "Loomx",
          version: "0.1.0",
        },
      });

      this.agentCapabilities = response.agentCapabilities;
      this.supportsLoadSession = Boolean(response.agentCapabilities?.loadSession);
      return response;
    } catch (err) {
      if (!this.closing && !(err instanceof acp.RequestError) && this.exitHandledPromise) {
        await raceWithTimeout(this.exitHandledPromise, PROMPT_EXIT_WAIT_MS);
        if (this.exitError) {
          throw new Error(this.exitError.message);
        }
      }
      throw err;
    }
  }

  private async watchProcessExit(proc: SpawnedProcess): Promise<void> {
    const code = await proc.exited;
    if (this.stderrTask) {
      await raceWithTimeout(this.stderrTask, EXIT_STDERR_GRACE_MS);
    }

    this.exited = true;
    this.cancelPendingPermissions();

    if (!this.closing) {
      const exitDetail = proc.signalCode
        ? `Agent process exited with signal ${proc.signalCode}`
        : `Agent process exited with code ${code}`;
      const stderrText = this.stderrBuffer.trim();
      const message = stderrText ? `${exitDetail}: ${stderrText}` : exitDetail;
      this.exitError = { message, code };

      if ((this.activePrompts.size > 0 || code !== 0) && !this.emittedFatalError) {
        this.emittedFatalError = true;
        const firstActiveNativeSession = this.activePrompts.values().next().value as
          | string
          | undefined;
        this.emit({
          type: "error",
          sessionId: this.resolveEventSessionId(firstActiveNativeSession),
          message,
          code,
          fatal: true,
        });
      }

      this.sdkConnection?.close(new Error(message));
    }

    this.options.onExit?.({ code, signal: proc.signalCode ?? null });
  }

  private async consumeStderr(stderr: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stderr.getReader();
    const decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) {
          break;
        }
        if (value) {
          this.appendStderr(decoder.decode(value, { stream: true }));
        }
      }
      this.appendStderr(decoder.decode());
    } catch {
      // Ignore stream read errors during process teardown.
    } finally {
      reader.releaseLock();
    }
  }

  private appendStderr(chunk: string): void {
    if (!chunk) {
      return;
    }
    this.stderrBuffer += chunk;
    if (this.stderrBuffer.length > MAX_STDERR_CHARS) {
      this.stderrBuffer = this.stderrBuffer.slice(-MAX_STDERR_CHARS);
    }
  }

  private handleSessionUpdate(notification: acp.SessionNotification): void {
    const sessionId = this.resolveEventSessionId(notification.sessionId);
    const { update } = notification;

    switch (update.sessionUpdate) {
      case "agent_message_chunk":
        if (update.content.type === "text") {
          this.emit({
            type: "text_delta",
            sessionId,
            text: update.content.text,
          });
        }
        break;

      case "agent_thought_chunk":
        if (update.content.type === "text") {
          this.emit({
            type: "thought_delta",
            sessionId,
            text: update.content.text,
          });
        }
        break;

      case "tool_call": {
        const { output, diff } = extractToolCallDetails(update.content, update.rawOutput);
        const toolCall: ToolCallRecord = {
          id: update.toolCallId,
          title: update.title,
          name: update.name ?? undefined,
          kind: update.kind ?? undefined,
          status: update.status ?? "pending",
          input: update.rawInput,
          output,
          diff,
          locations: update.locations?.map((loc) =>
            loc.line != null ? `${loc.path}:${loc.line}` : loc.path,
          ),
        };
        this.emit({
          type: "tool_call",
          sessionId,
          toolCall,
        });
        break;
      }

      case "tool_call_update": {
        const { output, diff } = extractToolCallDetails(update.content, update.rawOutput);
        this.emit({
          type: "tool_call_update",
          sessionId,
          toolCallId: update.toolCallId,
          status: update.status ?? undefined,
          title: update.title ?? undefined,
          name: update.name ?? undefined,
          kind: update.kind ?? undefined,
          input: update.rawInput,
          output,
          diff,
          locations: update.locations
            ? update.locations.map((loc) =>
                loc.line != null ? `${loc.path}:${loc.line}` : loc.path,
              )
            : undefined,
        });
        break;
      }

      case "config_option_update":
        this.recordSessionState(notification.sessionId, undefined, update.configOptions);
        break;

      case "current_mode_update": {
        const prevModes = this.sessionStates.get(notification.sessionId)?.modes;
        if (prevModes) {
          this.recordSessionState(
            notification.sessionId,
            { ...prevModes, currentModeId: update.currentModeId },
            undefined,
          );
        }
        break;
      }

      case "session_info_update":
        this.emit({
          type: "session_info_update",
          sessionId,
          title: update.title ?? undefined,
          updatedAt: update.updatedAt ?? undefined,
        });
        break;

      default:
        break;
    }
  }

  private handlePermissionRequest(
    params: acp.RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<acp.RequestPermissionResponse> {
    const requestId = crypto.randomUUID();
    const rawInput = params.toolCall.rawInput;
    const command =
      isRecord(rawInput) && typeof rawInput.command === "string" ? rawInput.command : undefined;
    const { output } = extractToolCallDetails(params.toolCall.content, undefined);
    const description =
      isRecord(rawInput) && typeof rawInput.description === "string"
        ? rawInput.description
        : output;

    const request: PermissionRequest = {
      requestId,
      sessionId: this.options.sessionId ?? params.sessionId,
      agentId: this.options.agentId ?? "unknown",
      toolCallId: params.toolCall.toolCallId,
      toolName:
        params.toolCall.name ?? params.toolCall.kind ?? params.toolCall.title ?? "tool",
      title: params.toolCall.title ?? undefined,
      description,
      command,
      paths: params.toolCall.locations?.map((loc) => loc.path),
      raw: params,
      createdAt: Date.now(),
    };

    return new Promise<acp.RequestPermissionResponse>((resolve) => {
      const cleanupAbort = () => {
        signal.removeEventListener("abort", onAbort);
      };

      const onAbort = () => {
        if (!this.pendingPermissions.has(requestId)) {
          return;
        }
        this.pendingPermissions.delete(requestId);
        resolve({ outcome: { outcome: "cancelled" } });
      };

      this.pendingPermissions.set(requestId, {
        nativeSessionId: params.sessionId,
        options: params.options,
        resolve: (response) => {
          cleanupAbort();
          resolve(response);
        },
      });

      if (signal.aborted) {
        onAbort();
        return;
      }

      signal.addEventListener("abort", onAbort, { once: true });

      this.emit({
        type: "permission_request",
        sessionId: this.resolveEventSessionId(params.sessionId),
        request,
      });
    });
  }

  private cancelPendingPermissions(nativeSessionId?: string): void {
    for (const [requestId, pending] of this.pendingPermissions) {
      if (nativeSessionId === undefined || pending.nativeSessionId === nativeSessionId) {
        this.pendingPermissions.delete(requestId);
        pending.resolve({ outcome: { outcome: "cancelled" } });
      }
    }
  }

  private recordSessionState(
    nativeSessionId: string,
    modes?: acp.SessionModeState | null,
    configOptions?: acp.SessionConfigOption[] | null,
    rawResponse?: unknown,
  ): void {
    const prev = this.sessionStates.get(nativeSessionId) ?? {};
    const nextModes = modes !== undefined ? modes : prev.modes;
    const nextConfigOptions = configOptions !== undefined ? configOptions : prev.configOptions;
    const modelConfigId =
      configOptions !== undefined ? extractModelConfigId(configOptions) : prev.modelConfigId;
    const availableModels =
      configOptions !== undefined || rawResponse !== undefined
        ? extractAvailableModels(nextConfigOptions, rawResponse)
        : prev.availableModels;
    this.sessionStates.set(nativeSessionId, {
      modes: nextModes,
      configOptions: nextConfigOptions,
      modelConfigId,
      availableModels,
    });
  }

  private requireAgentContext(): acp.ClientContext {
    if (this.isClosed) {
      throw new Error(this.exitError?.message ?? "ACP connection is closed");
    }
    if (!this.sdkConnection || !this.initializedResponse) {
      throw new Error("ACP connection is not initialized. Call initialize() first.");
    }
    return this.sdkConnection.agent;
  }

  private resolveEventSessionId(nativeSessionId?: string): string | undefined {
    return this.options.sessionId ?? nativeSessionId;
  }

  private emit(event: AcpEvent): void {
    for (const listener of [...this.listeners]) {
      try {
        listener(event);
      } catch {
        // Keep dispatching to remaining listeners if one throws.
      }
    }
  }
}

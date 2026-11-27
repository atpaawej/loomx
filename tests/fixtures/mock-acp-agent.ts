import * as acp from "@agentclientprotocol/sdk";
import type { FileSink } from "bun";

function writableFromFileSink(sink: FileSink): WritableStream<Uint8Array> {
  return new WritableStream<Uint8Array>({
    async write(chunk) {
      await sink.write(chunk);
      await sink.flush();
    },
    async close() {
      await sink.end();
    },
    abort() {
      sink.end();
    },
  });
}

interface MockSessionState {
  cwd: string;
  mode: string;
  model: string;
  cancelled: boolean;
  cancelWaiter?: () => void;
}

const supportsLoadSession =
  process.env.MOCK_LOAD_SESSION !== "0" && process.env.MOCK_LOAD_SESSION !== "false";

let sessionCounter = 0;
const sessions = new Map<string, MockSessionState>();
let lastClientCapabilities: acp.ClientCapabilities | undefined;

function extractPromptText(prompt: acp.ContentBlock[]): string {
  return prompt
    .filter((block): block is acp.TextContent & { type: "text" } => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

function defaultModes(currentModeId = "ask"): acp.SessionModeState {
  return {
    currentModeId,
    availableModes: [
      { id: "ask", name: "Ask" },
      { id: "accept-edits", name: "Accept Edits" },
      { id: "auto", name: "Auto" },
      { id: "plan", name: "Plan" },
    ],
  };
}

function defaultConfigOptions(currentModel = "default"): acp.SessionConfigOption[] {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue: currentModel,
      options: [
        { value: "default", name: "Default" },
        { value: "mock-pro", name: "Mock Pro" },
      ],
    },
  ];
}

const agentApp = acp
  .agent({ name: "mock-acp-agent" })
  .onRequest(acp.methods.agent.initialize, ({ params }) => {
    lastClientCapabilities = params.clientCapabilities;
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: supportsLoadSession,
      },
      agentInfo: {
        name: "mock-acp-agent",
        version: "1.0.0",
      },
    };
  })
  .onRequest(acp.methods.agent.session.new, ({ params }) => {
    const sessionId = `mock-session-${++sessionCounter}`;
    sessions.set(sessionId, {
      cwd: params.cwd,
      mode: "ask",
      model: "default",
      cancelled: false,
    });
    return {
      sessionId,
      modes: defaultModes("ask"),
      configOptions: defaultConfigOptions("default"),
    };
  })
  .onRequest(acp.methods.agent.session.load, ({ params }) => {
    if (!supportsLoadSession) {
      throw acp.RequestError.methodNotFound(acp.methods.agent.session.load);
    }
    const existing = sessions.get(params.sessionId) ?? {
      cwd: params.cwd,
      mode: "ask",
      model: "default",
      cancelled: false,
    };
    sessions.set(params.sessionId, existing);
    return {
      modes: defaultModes(existing.mode),
      configOptions: defaultConfigOptions(existing.model),
    };
  })
  .onRequest(acp.methods.agent.session.setMode, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw acp.RequestError.sessionNotFound(params.sessionId);
    }
    session.mode = params.modeId;
    return {};
  })
  .onRequest(acp.methods.agent.session.setConfigOption, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw acp.RequestError.sessionNotFound(params.sessionId);
    }
    if (params.configId === "model" && typeof params.value === "string") {
      session.model = params.value;
    }
    return {
      configOptions: defaultConfigOptions(session.model),
    };
  })
  .onNotification(acp.methods.agent.session.cancel, ({ params }) => {
    const session = sessions.get(params.sessionId);
    if (session) {
      session.cancelled = true;
      session.cancelWaiter?.();
    }
  })
  .onRequest(acp.methods.agent.session.prompt, async ({ params, client }) => {
    const session = sessions.get(params.sessionId);
    if (!session) {
      throw acp.RequestError.sessionNotFound(params.sessionId);
    }
    session.cancelled = false;
    const text = extractPromptText(params.prompt);

    const sendText = async (chunk: string) => {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: chunk },
        },
      });
    };

    if (process.env.CRASH_ON_PROMPT === "1" || text.includes("CRASH_ME")) {
      await sendText("partial-before-crash");
      await new Promise((resolve) => setTimeout(resolve, 15));
      process.stderr.write("mock agent fatal crash\n");
      process.exit(1);
    }

    if (text.includes("REPORT_CAPS")) {
      await sendText(JSON.stringify(lastClientCapabilities ?? {}));
      return { stopReason: "end_turn" };
    }

    if (text.includes("NEED_ALWAYS_ONLY_PERMISSION")) {
      const permResponse = await client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc-perm-always",
            title: "Configure session setting",
            name: "config",
            kind: "other",
            status: "pending",
          },
          options: [
            { optionId: "allow_always", name: "Allow session", kind: "allow_always" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      );

      if (permResponse.outcome.outcome === "cancelled") {
        return { stopReason: "cancelled" };
      }
      if (
        permResponse.outcome.outcome === "selected" &&
        permResponse.outcome.optionId === "allow_always"
      ) {
        await sendText("Permission granted: allow_always");
      } else {
        await sendText("Permission denied");
      }
      return { stopReason: "end_turn" };
    }

    if (text.includes("NEED_PERMISSION_CRASH")) {
      await sendText("Requesting permission before crash... ");
      const permReq = client.request(acp.methods.client.session.requestPermission, {
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "tc-perm-crash",
          title: "Risky command",
          name: "bash",
          kind: "execute",
          status: "pending",
          rawInput: { command: "echo boom" },
        },
        options: [
          { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject_once", name: "Deny", kind: "reject_once" },
        ],
      });
      void permReq.catch(() => {});
      await new Promise((resolve) => setTimeout(resolve, 60));
      process.stderr.write("mock agent fatal crash during permission\n");
      process.exit(1);
    }

    if (text.includes("NEED_PERMISSION")) {
      await sendText("Requesting permission... ");
      const permResponse = await client.request(
        acp.methods.client.session.requestPermission,
        {
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc-perm-1",
            title: "Run shell command",
            name: "bash",
            kind: "execute",
            status: "pending",
            rawInput: { command: "echo hello" },
            locations: [{ path: `${session.cwd}/README.md` }],
          },
          options: [
            { optionId: "allow_once", name: "Allow once", kind: "allow_once" },
            { optionId: "allow_always", name: "Allow session", kind: "allow_always" },
            { optionId: "reject_once", name: "Deny", kind: "reject_once" },
          ],
        },
      );

      if (permResponse.outcome.outcome === "cancelled" || session.cancelled) {
        await sendText("Permission cancelled");
        return { stopReason: "cancelled" };
      }
      if (
        permResponse.outcome.outcome === "selected" &&
        (permResponse.outcome.optionId === "allow_once" ||
          permResponse.outcome.optionId === "allow_always")
      ) {
        await sendText(`Permission granted: ${permResponse.outcome.optionId}`);
      } else {
        await sendText("Permission denied");
      }
      return { stopReason: "end_turn" };
    }

    if (text.includes("WITH_TOOL")) {
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "tc-edit-1",
          title: "Edit app.ts",
          kind: "edit",
          status: "in_progress",
          rawInput: { path: "/tmp/app.ts" },
          locations: [{ path: "/tmp/app.ts" }],
        },
      });
      await client.notify(acp.methods.client.session.update, {
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-edit-1",
          status: "completed",
          content: [
            {
              type: "diff",
              path: "/tmp/app.ts",
              oldText: "const a = 1;",
              newText: "const a = 2;",
            },
            {
              type: "content",
              content: { type: "text", text: "Updated /tmp/app.ts" },
            },
          ],
        },
      });
      await sendText("Tool finished.");
      return { stopReason: "end_turn" };
    }

    if (text.includes("SLOW_TURN")) {
      await sendText("Working...");
      await new Promise<void>((resolve) => {
        if (session.cancelled) {
          resolve();
          return;
        }
        session.cancelWaiter = resolve;
      });
      return { stopReason: "cancelled" };
    }

    if (text.includes("STATE_CHECK")) {
      await sendText(`mode=${session.mode};model=${session.model}`);
      return { stopReason: "end_turn" };
    }

    await sendText("Hello ");
    await sendText(`echo:${text}`);
    return { stopReason: "end_turn" };
  });

const stream = acp.ndJsonStream(
  writableFromFileSink(Bun.stdout.writer()),
  Bun.stdin.stream(),
);

const conn = agentApp.connect(stream);
await conn.closed;

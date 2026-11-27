import { Box, Text, useInput, useWindowSize, type Key } from "ink";
import React, { useRef, useState } from "react";
import type { PermissionDecision, PermissionRequest } from "../types";
import { FX_THEME, HorizontalRule } from "./theme";

export interface PermissionPromptHandle {
  handleInput: (input: string, key: Key) => void;
}

export interface PermissionPromptProps {
  request: PermissionRequest;
  onDecision: (requestId: string, decision: PermissionDecision) => void;
  isActive?: boolean;
  pendingCount?: number;
  controlRef?: React.RefObject<PermissionPromptHandle | null>;
}

const OPTIONS: ReadonlyArray<{
  keyHint: string;
  label: string;
  decision: PermissionDecision;
}> = [
  { keyHint: "1/y", label: "Allow once", decision: "allow-once" },
  { keyHint: "2/s", label: "Allow session", decision: "allow-session" },
  { keyHint: "3/n", label: "Deny", decision: "deny" },
];

/**
 * `fx`-style rule-framed inline approval panel for pending ACP `session/request_permission` requests.
 * Supports quick keys (`1`/`y`, `2`/`s`, `3`/`n`) as well as arrow navigation + Enter.
 */
export function PermissionPrompt({
  request,
  onDecision,
  isActive = true,
  pendingCount = 1,
  controlRef,
}: PermissionPromptProps): React.JSX.Element {
  const { columns } = useWindowSize();
  const terminalWidth = Math.max(40, columns ?? 80);

  const [selectedIndex, setSelectedIndex] = useState(0);
  const selectedIndexRef = useRef(0);
  const lastRequestIdRef = useRef<string>(request.requestId);
  const resolvedRequestIdRef = useRef<string | null>(null);
  const onDecisionRef = useRef(onDecision);
  onDecisionRef.current = onDecision;
  const requestRef = useRef(request);
  requestRef.current = request;

  // Reset synchronously on requestId change so rapid inputs right after render see fresh state.
  if (lastRequestIdRef.current !== request.requestId) {
    lastRequestIdRef.current = request.requestId;
    selectedIndexRef.current = 0;
    resolvedRequestIdRef.current = null;
    if (selectedIndex !== 0) {
      setSelectedIndex(0);
    }
  }

  const submitDecision = (decision: PermissionDecision) => {
    const reqId = requestRef.current.requestId;
    if (resolvedRequestIdRef.current === reqId) {
      return;
    }
    resolvedRequestIdRef.current = reqId;
    onDecisionRef.current(reqId, decision);
  };

  const handleInput = (input: string, key: Key) => {
    const lower = input.toLowerCase();
    if (input === "1" || lower === "y") {
      submitDecision("allow-once");
      return;
    }
    if (input === "2" || lower === "s") {
      submitDecision("allow-session");
      return;
    }
    if (input === "3" || lower === "n") {
      submitDecision("deny");
      return;
    }

    if (key.leftArrow || key.upArrow) {
      const next = (selectedIndexRef.current + OPTIONS.length - 1) % OPTIONS.length;
      selectedIndexRef.current = next;
      setSelectedIndex(next);
      return;
    }

    if (key.rightArrow || key.downArrow || key.tab) {
      const next = (selectedIndexRef.current + 1) % OPTIONS.length;
      selectedIndexRef.current = next;
      setSelectedIndex(next);
      return;
    }

    if (key.return) {
      const chosen = OPTIONS[selectedIndexRef.current] ?? OPTIONS[0]!;
      submitDecision(chosen.decision);
    }
  };

  if (controlRef) {
    controlRef.current = { handleInput };
  }

  useInput(handleInput, { isActive });

  const primaryTitle = request.title ?? request.toolName;
  const showToolNameBadge = request.title && request.title !== request.toolName;

  return (
    <Box flexDirection="column">
      <HorizontalRule maxWidth={terminalWidth} />

      <Box flexDirection="row" gap={1}>
        <Text bold color={FX_THEME.bright}>
          Approval required
        </Text>
        <Text color={FX_THEME.muted}>· {request.agentId}</Text>
        {pendingCount > 1 ? <Text color={FX_THEME.muted}>({pendingCount} queued)</Text> : null}
      </Box>

      <Box flexDirection="column" paddingLeft={2} marginTop={1}>
        <Box flexDirection="row" gap={1}>
          <Text bold color={FX_THEME.bright}>
            {primaryTitle}
          </Text>
          {showToolNameBadge ? <Text color={FX_THEME.muted}>({request.toolName})</Text> : null}
        </Box>

        {request.command ? <Text color={FX_THEME.subtle}>$ {request.command}</Text> : null}

        {request.paths && request.paths.length > 0 ? (
          <Text color={FX_THEME.muted}>paths: {request.paths.join(", ")}</Text>
        ) : null}

        {request.description ? <Text color={FX_THEME.muted}>{request.description}</Text> : null}
      </Box>

      <Box flexDirection="row" gap={2} paddingLeft={2} marginTop={1}>
        {OPTIONS.map((opt, idx) => {
          const isSelected = idx === selectedIndex;
          return (
            <Text
              key={opt.decision}
              bold={isSelected}
              inverse={isSelected}
              color={isSelected ? FX_THEME.bright : FX_THEME.muted}
            >
              {` ${opt.keyHint} ${opt.label} `}
            </Text>
          );
        })}
      </Box>

      <HorizontalRule maxWidth={terminalWidth} />
      <Text color={FX_THEME.muted}>
        1–3 choose now     ↑↓ options     enter confirm     esc cancel
      </Text>
    </Box>
  );
}

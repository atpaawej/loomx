import { Box, Text, useInput, type Key } from "ink";
import React, { useRef, useState } from "react";
import type { PermissionDecision, PermissionRequest } from "../types";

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
  color: string;
}> = [
  { keyHint: "1/y", label: "Allow once", decision: "allow-once", color: "green" },
  { keyHint: "2/s", label: "Allow session", decision: "allow-session", color: "cyan" },
  { keyHint: "3/n", label: "Deny", decision: "deny", color: "red" },
];

/**
 * Inline approval card for pending ACP `session/request_permission` requests.
 * Supports quick keys (`1`/`y`, `2`/`s`, `3`/`n`) as well as arrow navigation + Enter.
 */
export function PermissionPrompt({
  request,
  onDecision,
  isActive = true,
  pendingCount = 1,
  controlRef,
}: PermissionPromptProps): React.JSX.Element {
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
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
      marginBottom={1}
    >
      <Box flexDirection="row" gap={1}>
        <Text bold color="yellow">
          ! Approval required
        </Text>
        <Text dimColor>[{request.agentId}]</Text>
        {pendingCount > 1 ? <Text color="magenta">({pendingCount} queued)</Text> : null}
      </Box>

      <Box flexDirection="row" gap={1}>
        <Text bold>{primaryTitle}</Text>
        {showToolNameBadge ? <Text dimColor>({request.toolName})</Text> : null}
      </Box>

      {request.command ? <Text color="cyan">$ {request.command}</Text> : null}

      {request.paths && request.paths.length > 0 ? (
        <Text dimColor>paths: {request.paths.join(", ")}</Text>
      ) : null}

      {request.description ? <Text dimColor>{request.description}</Text> : null}

      <Box flexDirection="row" gap={2} marginTop={1}>
        {OPTIONS.map((opt, idx) => {
          const isSelected = idx === selectedIndex;
          return (
            <Text
              key={opt.decision}
              bold={isSelected}
              inverse={isSelected}
              color={isSelected ? opt.color : undefined}
              dimColor={!isSelected}
            >
              {` [${opt.keyHint}] ${opt.label} `}
            </Text>
          );
        })}
      </Box>

      <Text dimColor>
        keys: 1/y allow once · 2/s allow session · 3/n deny · arrows+Enter
      </Text>
    </Box>
  );
}

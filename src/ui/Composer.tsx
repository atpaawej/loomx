import { Box, Text, useInput, usePaste, type Key } from "ink";
import React, { useMemo, useRef, useState } from "react";
import type { ExecutionMode } from "../types";
import { getCommandHints } from "./commands";

export interface ComposerHandle {
  handleInput: (input: string, key: Key) => void;
  handlePaste: (pasted: string) => void;
}

export interface ComposerProps {
  isBusy: boolean;
  isInputActive?: boolean;
  showCursor?: boolean;
  agentLabel?: string;
  mode?: ExecutionMode;
  onSubmit: (text: string) => void;
  onCancelTurn: () => void;
  onNextSession: () => void;
  onPrevSession: () => void;
  onQuit?: () => void;
  controlRef?: React.RefObject<ComposerHandle | null>;
}

interface TextBufferState {
  value: string;
  cursor: number;
}

function clampCursor(value: string, cursor: number): number {
  return Math.max(0, Math.min(value.length, cursor));
}

function insertAtCursor(state: TextBufferState, chunk: string): TextBufferState {
  const normalized = chunk.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const nextValue =
    state.value.slice(0, state.cursor) + normalized + state.value.slice(state.cursor);
  return {
    value: nextValue,
    cursor: state.cursor + normalized.length,
  };
}

function moveVertical(state: TextBufferState, delta: -1 | 1): TextBufferState {
  const before = state.value.slice(0, state.cursor);
  const linesBefore = before.split("\n");
  const currentLineIdx = linesBefore.length - 1;
  const col = linesBefore[currentLineIdx]!.length;
  const allLines = state.value.split("\n");
  const targetLineIdx = currentLineIdx + delta;

  if (targetLineIdx < 0 || targetLineIdx >= allLines.length) {
    return state;
  }

  let offset = 0;
  for (let i = 0; i < targetLineIdx; i++) {
    offset += allLines[i]!.length + 1;
  }
  const targetCol = Math.min(col, allLines[targetLineIdx]!.length);
  return {
    value: state.value,
    cursor: offset + targetCol,
  };
}

function lineStartOffset(value: string, cursor: number): number {
  const idx = value.lastIndexOf("\n", Math.max(0, cursor - 1));
  return idx === -1 ? 0 : idx + 1;
}

function lineEndOffset(value: string, cursor: number): number {
  const idx = value.indexOf("\n", cursor);
  return idx === -1 ? value.length : idx;
}

function deleteWordBeforeCursor(state: TextBufferState): TextBufferState {
  if (state.cursor === 0) {
    return state;
  }
  const before = state.value.slice(0, state.cursor);
  const trimmed = before.replace(/[ \t]+$/, "");
  const cut = trimmed.replace(/\S+$/, "");
  const nextCursor = cut.length;
  return {
    value: state.value.slice(0, nextCursor) + state.value.slice(state.cursor),
    cursor: nextCursor,
  };
}

function renderLinesWithCursor(
  value: string,
  cursor: number,
  showCursor: boolean,
): React.JSX.Element[] {
  if (value.length === 0) {
    return [
      <Text key="empty">
        {showCursor ? <Text inverse> </Text> : null}
        <Text dimColor>Ask anything, or type / for commands…</Text>
      </Text>,
    ];
  }

  const lines = value.split("\n");
  let offset = 0;

  return lines.map((line, lineIdx) => {
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    offset = lineEnd + 1;

    if (!showCursor || cursor < lineStart || cursor > lineEnd) {
      return <Text key={lineIdx}>{line.length > 0 ? line : " "}</Text>;
    }

    const rel = cursor - lineStart;
    const before = line.slice(0, rel);
    const activeChar = rel < line.length ? line[rel]! : " ";
    const after = rel < line.length ? line.slice(rel + 1) : "";

    return (
      <Text key={lineIdx}>
        {before}
        <Text inverse>{activeChar}</Text>
        {after}
      </Text>
    );
  });
}

/**
 * Multi-line prompt composer with slash-command hints, Tab completion,
 * prompt history, `Ctrl+J`/`Shift+Enter` newlines, and `Enter` submit.
 */
export function Composer({
  isBusy,
  isInputActive = true,
  showCursor,
  agentLabel,
  mode,
  onSubmit,
  onCancelTurn,
  onNextSession,
  onPrevSession,
  onQuit,
  controlRef,
}: ComposerProps): React.JSX.Element {
  const [buffer, setBuffer] = useState<TextBufferState>({ value: "", cursor: 0 });
  const bufferRef = useRef<TextBufferState>({ value: "", cursor: 0 });
  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef<number>(-1);

  const propsRef = useRef({
    isBusy,
    onSubmit,
    onCancelTurn,
    onNextSession,
    onPrevSession,
    onQuit,
  });
  propsRef.current = {
    isBusy,
    onSubmit,
    onCancelTurn,
    onNextSession,
    onPrevSession,
    onQuit,
  };

  const commitBuffer = (next: TextBufferState) => {
    const clamped = {
      value: next.value,
      cursor: clampCursor(next.value, next.cursor),
    };
    bufferRef.current = clamped;
    setBuffer(clamped);
  };

  const handlePaste = (pasted: string) => {
    if (!pasted) return;
    historyIdxRef.current = -1;
    commitBuffer(insertAtCursor(bufferRef.current, pasted));
  };

  const submitCurrentBuffer = () => {
    const trimmed = bufferRef.current.value.trim();
    if (!trimmed) {
      return;
    }
    historyRef.current = [...historyRef.current.slice(-49), bufferRef.current.value];
    historyIdxRef.current = -1;
    commitBuffer({ value: "", cursor: 0 });
    propsRef.current.onSubmit(trimmed);
  };

  const handleInput = (input: string, key: Key) => {
    const {
      isBusy: busy,
      onCancelTurn: cancelTurn,
      onNextSession: nextSession,
      onPrevSession: prevSession,
      onQuit: quit,
    } = propsRef.current;

    if (key.ctrl && input.toLowerCase() === "c") {
      quit?.();
      return;
    }

    if (key.ctrl && input.toLowerCase() === "n") {
      nextSession();
      return;
    }

    if (key.ctrl && input.toLowerCase() === "p") {
      prevSession();
      return;
    }

    if (key.escape) {
      if (busy) {
        cancelTurn();
      }
      return;
    }

    // Newline shortcuts: Ctrl+J (linefeed '\n' or Kitty ctrl+j) and Shift/Meta+Enter
    const isNewlineShortcut =
      (key.return && (key.shift || key.meta)) ||
      (key.ctrl && input.toLowerCase() === "j") ||
      (!key.return && input === "\n");

    if (isNewlineShortcut) {
      historyIdxRef.current = -1;
      commitBuffer(insertAtCursor(bufferRef.current, "\n"));
      return;
    }

    if (key.return) {
      submitCurrentBuffer();
      return;
    }

    if (key.tab) {
      const hints = getCommandHints(bufferRef.current.value);
      if (hints.length > 0 && !bufferRef.current.value.includes(" ")) {
        const completed = `/${hints[0]!.name} `;
        commitBuffer({ value: completed, cursor: completed.length });
      }
      return;
    }

    if (key.ctrl && input.toLowerCase() === "u") {
      historyIdxRef.current = -1;
      commitBuffer({ value: "", cursor: 0 });
      return;
    }

    if (key.ctrl && input.toLowerCase() === "w") {
      historyIdxRef.current = -1;
      commitBuffer(deleteWordBeforeCursor(bufferRef.current));
      return;
    }

    if ((key.ctrl && input.toLowerCase() === "a") || key.home) {
      commitBuffer({
        ...bufferRef.current,
        cursor: lineStartOffset(bufferRef.current.value, bufferRef.current.cursor),
      });
      return;
    }

    if ((key.ctrl && input.toLowerCase() === "e") || key.end) {
      commitBuffer({
        ...bufferRef.current,
        cursor: lineEndOffset(bufferRef.current.value, bufferRef.current.cursor),
      });
      return;
    }

    // Ink 8 maps both DEL (\x7f) and BS (\x08) to `key.backspace`, and CSI 3~ (\x1b[3~) to `key.delete`.
    if (key.backspace || input === "\x7f" || input === "\b") {
      const cur = bufferRef.current;
      if (cur.cursor > 0) {
        commitBuffer({
          value: cur.value.slice(0, cur.cursor - 1) + cur.value.slice(cur.cursor),
          cursor: cur.cursor - 1,
        });
      }
      return;
    }

    if (key.delete) {
      const cur = bufferRef.current;
      if (cur.cursor < cur.value.length) {
        commitBuffer({
          value: cur.value.slice(0, cur.cursor) + cur.value.slice(cur.cursor + 1),
          cursor: cur.cursor,
        });
      }
      return;
    }

    if (key.leftArrow) {
      commitBuffer({
        ...bufferRef.current,
        cursor: Math.max(0, bufferRef.current.cursor - 1),
      });
      return;
    }

    if (key.rightArrow) {
      commitBuffer({
        ...bufferRef.current,
        cursor: Math.min(bufferRef.current.value.length, bufferRef.current.cursor + 1),
      });
      return;
    }

    if (key.upArrow) {
      const cur = bufferRef.current;
      if (cur.value.includes("\n")) {
        const moved = moveVertical(cur, -1);
        if (moved.cursor !== cur.cursor) {
          commitBuffer(moved);
          return;
        }
      }
      const history = historyRef.current;
      if (history.length > 0) {
        const nextIdx =
          historyIdxRef.current === -1
            ? history.length - 1
            : Math.max(0, historyIdxRef.current - 1);
        historyIdxRef.current = nextIdx;
        const entry = history[nextIdx] ?? "";
        commitBuffer({ value: entry, cursor: entry.length });
      }
      return;
    }

    if (key.downArrow) {
      const cur = bufferRef.current;
      if (cur.value.includes("\n")) {
        const moved = moveVertical(cur, 1);
        if (moved.cursor !== cur.cursor) {
          commitBuffer(moved);
          return;
        }
      }
      const history = historyRef.current;
      if (historyIdxRef.current !== -1) {
        if (historyIdxRef.current + 1 >= history.length) {
          historyIdxRef.current = -1;
          commitBuffer({ value: "", cursor: 0 });
        } else {
          const nextIdx = historyIdxRef.current + 1;
          historyIdxRef.current = nextIdx;
          const entry = history[nextIdx] ?? "";
          commitBuffer({ value: entry, cursor: entry.length });
        }
      }
      return;
    }

    if (!key.ctrl && !key.meta && input.length > 0) {
      historyIdxRef.current = -1;
      // Ink's input parser leaves '\r' bundled with preceding fast-typed text
      // (e.g. "cmd\r"), whereas bracketed pastes route through usePaste instead.
      if (input.includes("\r") && !input.includes("\n")) {
        const parts = input.split("\r");
        for (let i = 0; i < parts.length; i++) {
          const segment = parts[i] ?? "";
          if (segment.length > 0) {
            commitBuffer(insertAtCursor(bufferRef.current, segment));
          }
          if (i < parts.length - 1) {
            submitCurrentBuffer();
          }
        }
        return;
      }
      commitBuffer(insertAtCursor(bufferRef.current, input));
    }
  };

  if (controlRef) {
    controlRef.current = { handleInput, handlePaste };
  }

  usePaste(handlePaste, { isActive: isInputActive });
  useInput(handleInput, { isActive: isInputActive });

  const commandHints = useMemo(() => getCommandHints(buffer.value).slice(0, 5), [buffer.value]);
  const cursorVisible = showCursor ?? isInputActive;
  const renderedLines = renderLinesWithCursor(buffer.value, buffer.cursor, cursorVisible);

  return (
    <Box flexDirection="column">
      <Box
        flexDirection="column"
        borderStyle="single"
        borderColor={isBusy ? "yellow" : "gray"}
        paddingX={1}
      >
        {renderedLines.map((lineNode, idx) => (
          <Box key={idx} flexDirection="row">
            <Text bold color={isBusy ? "yellow" : "green"}>
              {idx === 0 ? "❯ " : "  "}
            </Text>
            {lineNode}
          </Box>
        ))}
      </Box>

      {commandHints.length > 0 ? (
        <Box flexDirection="column" paddingLeft={1}>
          {commandHints.map((hint) => (
            <Box key={hint.name} flexDirection="row" gap={1}>
              <Text color="cyan">{hint.usage.padEnd(28)}</Text>
              <Text dimColor>{hint.description}</Text>
            </Box>
          ))}
        </Box>
      ) : null}

      <Box flexDirection="row" justifyContent="space-between" paddingX={1}>
        <Text dimColor>
          {isBusy
            ? "Esc cancel · Ctrl+N/P switch session"
            : "Enter send · Ctrl+J newline · Ctrl+N/P session · /help"}
        </Text>
        {agentLabel || mode ? (
          <Text dimColor>
            {[agentLabel, mode ? `mode:${mode}` : undefined].filter(Boolean).join(" · ")}
          </Text>
        ) : null}
      </Box>
    </Box>
  );
}

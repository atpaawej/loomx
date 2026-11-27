import { Box, Text, useInput, usePaste, useWindowSize, type Key } from "ink";
import React, { useMemo, useRef, useState } from "react";
import type { ExecutionMode } from "../types";
import { getCommandHints } from "./commands";
import { FX_THEME, HorizontalRule } from "./theme";

export interface ComposerHandle {
  handleInput: (input: string, key: Key) => void;
  handlePaste: (pasted: string) => void;
}

export interface ComposerProps {
  isBusy: boolean;
  isInputActive?: boolean;
  showCursor?: boolean;
  hideFooter?: boolean;
  agentLabel?: string;
  mode?: ExecutionMode;
  backgroundSummary?: string;
  onSubmit: (text: string) => void;
  onCancelTurn: () => void;
  onCycleMode?: () => void;
  onNextSession: () => void;
  onPrevSession: () => void;
  onQuit?: () => void;
  controlRef?: React.RefObject<ComposerHandle | null>;
}

interface TextBufferState {
  value: string;
  cursor: number;
}

const MAX_SLASH_RESULTS = 6;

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
    return [<Text key="empty">{showCursor ? <Text inverse> </Text> : null}</Text>];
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
 * `fx`-style borderless multi-line prompt composer with `┃ ` left rail,
 * inline rule-framed `/` autocomplete panel, and minimal `mode · agent/model` footer.
 */
export function Composer({
  isBusy,
  isInputActive = true,
  showCursor,
  hideFooter = false,
  agentLabel,
  mode,
  backgroundSummary,
  onSubmit,
  onCancelTurn,
  onCycleMode,
  onNextSession,
  onPrevSession,
  onQuit,
  controlRef,
}: ComposerProps): React.JSX.Element {
  const { columns } = useWindowSize();
  const terminalWidth = Math.max(40, columns ?? 80);

  const [buffer, setBuffer] = useState<TextBufferState>({ value: "", cursor: 0 });
  const [selectedHintIdx, setSelectedHintIdx] = useState(0);
  const bufferRef = useRef<TextBufferState>({ value: "", cursor: 0 });
  const selectedHintIdxRef = useRef(0);
  const historyRef = useRef<string[]>([]);
  const historyIdxRef = useRef<number>(-1);

  const propsRef = useRef({
    isBusy,
    onSubmit,
    onCancelTurn,
    onCycleMode,
    onNextSession,
    onPrevSession,
    onQuit,
  });
  propsRef.current = {
    isBusy,
    onSubmit,
    onCancelTurn,
    onCycleMode,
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
    selectedHintIdxRef.current = 0;
    setSelectedHintIdx(0);
  };

  const handlePaste = (pasted: string) => {
    if (!pasted) return;
    historyIdxRef.current = -1;
    commitBuffer(insertAtCursor(bufferRef.current, pasted));
  };

  const submitValue = (raw: string) => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return;
    }
    historyRef.current = [...historyRef.current.slice(-49), raw];
    historyIdxRef.current = -1;
    commitBuffer({ value: "", cursor: 0 });
    propsRef.current.onSubmit(trimmed);
  };

  const submitCurrentBuffer = () => {
    const curVal = bufferRef.current.value;
    const hints = getCommandHints(curVal);
    if (
      curVal.startsWith("/") &&
      !curVal.includes(" ") &&
      !curVal.includes("\n") &&
      hints.length > 0
    ) {
      const chosen = hints[Math.min(selectedHintIdxRef.current, hints.length - 1)]!;
      submitValue(`/${chosen.name}`);
      return;
    }
    submitValue(curVal);
  };

  const handleInput = (input: string, key: Key) => {
    const {
      isBusy: busy,
      onCancelTurn: cancelTurn,
      onCycleMode: cycleMode,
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

    if (key.shift && key.tab) {
      cycleMode?.();
      return;
    }

    const curVal = bufferRef.current.value;
    const activeSlashHints =
      curVal.startsWith("/") && !curVal.includes(" ") && !curVal.includes("\n")
        ? getCommandHints(curVal).slice(0, MAX_SLASH_RESULTS)
        : [];

    if (key.escape) {
      if (activeSlashHints.length > 0) {
        commitBuffer({ value: "", cursor: 0 });
        return;
      }
      if (busy) {
        cancelTurn();
      }
      return;
    }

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
      if (activeSlashHints.length > 0) {
        const chosen =
          activeSlashHints[Math.min(selectedHintIdxRef.current, activeSlashHints.length - 1)]!;
        const completed = `/${chosen.name} `;
        commitBuffer({ value: completed, cursor: completed.length });
      }
      return;
    }

    if (key.ctrl && input.toLowerCase() === "u") {
      historyIdxRef.current = -1;
      commitBuffer({ value: "", cursor: 0 });
      return;
    }

    if (key.ctrl && input.toLowerCase() === "k") {
      const cur = bufferRef.current;
      const end = lineEndOffset(cur.value, cur.cursor);
      commitBuffer({
        value: cur.value.slice(0, cur.cursor) + cur.value.slice(end),
        cursor: cur.cursor,
      });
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
      if (activeSlashHints.length > 0) {
        const next =
          (selectedHintIdxRef.current + activeSlashHints.length - 1) % activeSlashHints.length;
        selectedHintIdxRef.current = next;
        setSelectedHintIdx(next);
        return;
      }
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
      if (activeSlashHints.length > 0) {
        const next = (selectedHintIdxRef.current + 1) % activeSlashHints.length;
        selectedHintIdxRef.current = next;
        setSelectedHintIdx(next);
        return;
      }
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

  const allHints = useMemo(() => getCommandHints(buffer.value), [buffer.value]);
  const hasSpaceAfterSlash = buffer.value.startsWith("/") && buffer.value.includes(" ");
  const showSlashPanel =
    buffer.value.startsWith("/") &&
    !buffer.value.includes("\n") &&
    allHints.length > 0 &&
    (!hasSpaceAfterSlash || allHints.length === 1);
  const visibleHints = allHints.slice(0, MAX_SLASH_RESULTS);
  const clampedHintIdx =
    visibleHints.length > 0 ? Math.min(selectedHintIdx, visibleHints.length - 1) : 0;

  const cursorVisible = showCursor ?? isInputActive;
  const renderedLines = renderLinesWithCursor(buffer.value, buffer.cursor, cursorVisible);

  const statusParts: string[] = [];
  if (agentLabel) statusParts.push(agentLabel);
  if (backgroundSummary) statusParts.push(backgroundSummary);
  if (isBusy) statusParts.push("esc cancel");

  const headerLabel =
    buffer.value === "/"
      ? `Commands ${allHints.length} · type to filter`
      : hasSpaceAfterSlash
        ? `Commands ${allHints.length}`
        : `Results ${allHints.length} · type to filter`;

  return (
    <Box flexDirection="column">
      <Box flexDirection="column">
        {renderedLines.map((lineNode, idx) => (
          <Box key={idx} flexDirection="row">
            <Text color={FX_THEME.bright}>┃ </Text>
            {lineNode}
          </Box>
        ))}
      </Box>

      {showSlashPanel ? (
        <Box flexDirection="column">
          <HorizontalRule maxWidth={terminalWidth} />
          <Box flexDirection="row" justifyContent="space-between">
            <Text color={FX_THEME.muted}>{headerLabel}</Text>
            {!hasSpaceAfterSlash ? (
              <Text color={FX_THEME.muted}>1–{visibleHints.length}</Text>
            ) : null}
          </Box>
          <Text> </Text>
          {visibleHints.map((hint, idx) => {
            const isSelected = idx === clampedHintIdx;
            const cmdCol = `  ${hasSpaceAfterSlash ? hint.usage : `/${hint.name}`}`.padEnd(
              hasSpaceAfterSlash ? Math.min(34, Math.max(14, hint.usage.length + 4)) : 12,
            );
            const descWidth = Math.max(
              10,
              terminalWidth - cmdCol.length - hint.category.length - 1,
            );
            const descCol = hint.description.slice(0, descWidth).padEnd(descWidth);
            return (
              <Box key={hint.name} flexDirection="row">
                <Text bold={isSelected} color={isSelected ? FX_THEME.bright : FX_THEME.muted}>
                  {cmdCol}
                </Text>
                <Text bold={isSelected} color={FX_THEME.muted}>
                  {descCol}
                </Text>
                <Text color={FX_THEME.muted}>{hint.category}</Text>
              </Box>
            );
          })}
          <HorizontalRule maxWidth={terminalWidth} />
          <Text color={FX_THEME.muted}>↑↓ navigate     enter use     esc close</Text>
        </Box>
      ) : !hideFooter ? (
        <Box flexDirection="row" marginTop={1}>
          {mode ? <Text color={FX_THEME.subtle}>{mode}</Text> : null}
          {statusParts.length > 0 ? (
            <Text color={FX_THEME.muted}>
              {mode ? " · " : ""}
              {statusParts.join(" · ")}
            </Text>
          ) : null}
        </Box>
      ) : null}
    </Box>
  );
}

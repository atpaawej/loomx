import { Box, Text, useWindowSize } from "ink";
import React from "react";
import { FX_THEME } from "./theme";

/**
 * Normalizes CRLF line endings and strips/escapes unsafe control bytes & ANSI
 * escape sequences from untrusted model/tool text (`fx` `sanitizeModelText` style).
 */
export function sanitizeModelText(raw: string): string {
  if (!raw) return "";
  // Strip ANSI CSI / OSC escape sequences first, then escape remaining C0/C1 controls
  // except `\n` (0x0A) and `\t` (0x09).
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const withoutAnsi = normalized
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
  let out = "";
  for (let i = 0; i < withoutAnsi.length; i++) {
    const code = withoutAnsi.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || (code >= 0x20 && code !== 0x7f && !(code >= 0x80 && code <= 0x9f))) {
      out += withoutAnsi[i]!;
    } else if (code === 0x1b) {
      out += "\\x1b";
    }
  }
  return out;
}

interface InlineSpan {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  code?: boolean;
  dim?: boolean;
}

/**
 * Parses inline markdown (`**bold**`, `*italic*`, `~~strike~~`, `` `code` ``, `[label](url)`)
 * into styled spans without leaving raw markers on matched pairs.
 */
function parseInlineSpans(input: string, baseBold = false): InlineSpan[] {
  const spans: InlineSpan[] = [];
  let i = 0;
  let plain = "";

  const flushPlain = () => {
    if (plain.length > 0) {
      spans.push({ text: plain, bold: baseBold });
      plain = "";
    }
  };

  while (i < input.length) {
    if (input[i] === "\\" && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!~]/.test(input[i + 1]!)) {
      plain += input[i + 1]!;
      i += 2;
      continue;
    }

    if (input[i] === "`") {
      const closeIdx = input.indexOf("`", i + 1);
      if (closeIdx !== -1) {
        flushPlain();
        spans.push({ text: input.slice(i + 1, closeIdx), code: true, bold: baseBold });
        i = closeIdx + 1;
        continue;
      }
    }

    if (input[i] === "[") {
      const closeBracket = input.indexOf("]", i + 1);
      if (closeBracket !== -1 && input[closeBracket + 1] === "(") {
        const closeParen = input.indexOf(")", closeBracket + 2);
        if (closeParen !== -1) {
          flushPlain();
          const label = input.slice(i + 1, closeBracket);
          spans.push({ text: label, underline: true, bold: baseBold });
          i = closeParen + 1;
          continue;
        }
      }
    }

    if ((input.startsWith("**", i) || input.startsWith("__", i)) && input.length > i + 4) {
      const delim = input.slice(i, i + 2);
      const closeIdx = input.indexOf(delim, i + 2);
      if (closeIdx !== -1 && closeIdx > i + 2) {
        flushPlain();
        spans.push(...parseInlineSpans(input.slice(i + 2, closeIdx), true));
        i = closeIdx + 2;
        continue;
      }
    }

    if (input.startsWith("~~", i)) {
      const closeIdx = input.indexOf("~~", i + 2);
      if (closeIdx !== -1 && closeIdx > i + 2) {
        flushPlain();
        spans.push({ text: input.slice(i + 2, closeIdx), strikethrough: true, bold: baseBold });
        i = closeIdx + 2;
        continue;
      }
    }

    if ((input[i] === "*" || input[i] === "_") && input[i + 1] !== input[i]) {
      const delim = input[i]!;
      const closeIdx = input.indexOf(delim, i + 1);
      if (
        closeIdx !== -1 &&
        closeIdx > i + 1 &&
        input[i + 1] !== " " &&
        input[closeIdx - 1] !== " "
      ) {
        flushPlain();
        spans.push({ text: input.slice(i + 1, closeIdx), italic: true, bold: baseBold });
        i = closeIdx + 1;
        continue;
      }
    }

    plain += input[i]!;
    i++;
  }

  flushPlain();
  return spans;
}

/**
 * Word-wraps `spans` to `maxWidth` columns so Ink never breaks words mid-character
 * or strands trailing punctuation onto a new line.
 */
function wrapSpansToWidth(spans: InlineSpan[], maxWidth: number): InlineSpan[][] {
  if (maxWidth <= 4 || spans.length === 0) {
    return [spans];
  }

  // Split spans into atomic word/space tokens while preserving styling.
  interface StyledToken {
    text: string;
    isSpace: boolean;
    span: InlineSpan;
  }
  const tokens: StyledToken[] = [];
  for (const span of spans) {
    const parts = span.text.split(/(\s+)/);
    for (const part of parts) {
      if (!part) continue;
      tokens.push({
        text: part,
        isSpace: /^\s+$/.test(part),
        span: { ...span, text: part },
      });
    }
  }

  const lines: InlineSpan[][] = [];
  let currentLine: InlineSpan[] = [];
  let currentWidth = 0;

  const pushLine = () => {
    // Trim trailing whitespace token on wrapped lines.
    while (currentLine.length > 0 && /^\s+$/.test(currentLine[currentLine.length - 1]!.text)) {
      currentLine.pop();
    }
    lines.push(currentLine);
    currentLine = [];
    currentWidth = 0;
  };

  for (const tok of tokens) {
    if (tok.isSpace) {
      if (currentWidth === 0) continue; // Don't start wrapped line with space
      if (currentWidth + tok.text.length <= maxWidth) {
        currentLine.push(tok.span);
        currentWidth += tok.text.length;
      } else {
        pushLine();
      }
      continue;
    }

    if (currentWidth > 0 && currentWidth + tok.text.length > maxWidth) {
      pushLine();
    }

    if (tok.text.length > maxWidth) {
      // Very long unbreakable token (e.g. URL/path): chunk cleanly.
      let offset = 0;
      while (offset < tok.text.length) {
        const avail = Math.max(1, maxWidth - currentWidth);
        const chunk = tok.text.slice(offset, offset + avail);
        currentLine.push({ ...tok.span, text: chunk });
        currentWidth += chunk.length;
        offset += chunk.length;
        if (offset < tok.text.length) {
          pushLine();
        }
      }
    } else {
      currentLine.push(tok.span);
      currentWidth += tok.text.length;
    }
  }

  if (currentLine.length > 0 || lines.length === 0) {
    lines.push(currentLine);
  }
  return lines;
}

function renderSpanRow(
  spans: InlineSpan[],
  key: React.Key,
  color: string,
  underlineAll = false,
  wrap?: "wrap" | "truncate-end",
): React.JSX.Element {
  return (
    <Text key={key} color={color} underline={underlineAll} wrap={wrap}>
      {spans.map((span, idx) => (
        <Text
          key={idx}
          bold={span.bold}
          italic={span.italic}
          underline={underlineAll || span.underline}
          strikethrough={span.strikethrough}
          color={span.code ? FX_THEME.bright : span.dim ? FX_THEME.muted : color}
        >
          {span.text}
        </Text>
      ))}
    </Text>
  );
}

function WrappedInlineText({
  text,
  width,
  firstPrefix,
  firstPrefixColor,
  contPrefix,
  contPrefixColor,
  baseBold = false,
  underlineAll = false,
  color = FX_THEME.text,
  wrap,
}: {
  text: string;
  width: number;
  firstPrefix?: string;
  firstPrefixColor?: string;
  contPrefix?: string;
  contPrefixColor?: string;
  baseBold?: boolean;
  underlineAll?: boolean;
  color?: string;
  wrap?: "wrap" | "truncate-end";
}): React.JSX.Element {
  const prefixLen = Math.max(firstPrefix?.length ?? 0, contPrefix?.length ?? 0);
  const availWidth = Math.max(12, width - prefixLen);
  const spans = parseInlineSpans(text, baseBold);
  const wrappedLines = wrapSpansToWidth(spans, availWidth);

  return (
    <Box flexDirection="column">
      {wrappedLines.map((lineSpans, idx) => {
        const prefix = idx === 0 ? firstPrefix : (contPrefix ?? (firstPrefix ? " ".repeat(firstPrefix.length) : undefined));
        const pColor = idx === 0 ? firstPrefixColor : (contPrefixColor ?? firstPrefixColor);
        return (
          <Box key={idx} flexDirection="row">
            {prefix ? <Text color={pColor ?? FX_THEME.muted}>{prefix}</Text> : null}
            {renderSpanRow(lineSpans, idx, color, underlineAll, wrap)}
          </Box>
        );
      })}
    </Box>
  );
}

const FENCE_RE = /^(\s*)```([a-zA-Z0-9_+-]*)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BLOCKQUOTE_RE = /^(\s*)((?:>\s*)+)(.*)$/;
const TASK_LIST_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s*)(\d+)\.\s+(.*)$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEP_RE = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;

function splitTableCells(line: string): string[] {
  const trimmed = line.trim();
  const inner = trimmed.slice(1, trimmed.endsWith("|") ? -1 : undefined);
  return inner.split("|").map((cell) => cell.trim());
}

function stripMarkdownMarkers(text: string): string {
  return parseInlineSpans(text)
    .map((s) => s.text)
    .join("");
}

function renderTableBlock(
  tableLines: string[],
  keyPrefix: number,
  maxWidth: number,
): React.JSX.Element {
  const hasSeparator = tableLines.length >= 2 && TABLE_SEP_RE.test(tableLines[1]!);
  const rawRows = tableLines
    .filter((_, idx) => !(hasSeparator && idx === 1))
    .map(splitTableCells);

  const colCount = Math.max(1, ...rawRows.map((r) => r.length));
  const sepWidth = (colCount - 1) * 3; // " │ "
  const minColWidth = 6;
  const maxAllowedTotal = Math.max(20, maxWidth - sepWidth);

  const naturalWidths = Array.from({ length: colCount }, (_, colIdx) =>
    Math.max(
      3,
      ...rawRows.map((row) => stripMarkdownMarkers(row[colIdx] ?? "").length),
    ),
  );

  const totalNatural = naturalWidths.reduce((a, b) => a + b, 0);
  const colWidths =
    totalNatural <= maxAllowedTotal
      ? naturalWidths
      : naturalWidths.map((w) =>
          Math.max(minColWidth, Math.floor((w / totalNatural) * maxAllowedTotal)),
        );

  const elements: React.JSX.Element[] = [];

  for (let rIdx = 0; rIdx < rawRows.length; rIdx++) {
    const row = rawRows[rIdx]!;
    const isHeader = hasSeparator && rIdx === 0;
    const wrappedCols = colWidths.map((colW, cIdx) => {
      const cellText = stripMarkdownMarkers(row[cIdx] ?? "");
      if (cellText.length <= colW) return [cellText];
      return wrapSpansToWidth([{ text: cellText }], colW).map((line) =>
        line.map((s) => s.text).join(""),
      );
    });
    const rowHeight = Math.max(1, ...wrappedCols.map((c) => c.length));

    for (let lineIdx = 0; lineIdx < rowHeight; lineIdx++) {
      elements.push(
        <Box key={`${keyPrefix}-r${rIdx}-l${lineIdx}`} flexDirection="row">
          {colWidths.map((colW, cIdx) => {
            const cellLine = (wrappedCols[cIdx]![lineIdx] ?? "").padEnd(colW);
            return (
              <React.Fragment key={cIdx}>
                {cIdx > 0 ? <Text color={FX_THEME.divider}> │ </Text> : null}
                <Text bold={isHeader} color={isHeader ? FX_THEME.bright : FX_THEME.text}>
                  {cellLine}
                </Text>
              </React.Fragment>
            );
          })}
        </Box>,
      );
    }

    if (isHeader) {
      elements.push(
        <Text key={`${keyPrefix}-sep`} color={FX_THEME.divider}>
          {colWidths.map((w) => "─".repeat(w)).join("─┼─")}
        </Text>,
      );
    }
  }

  return (
    <Box key={`tbl-${keyPrefix}`} flexDirection="column">
      {elements}
    </Box>
  );
}

/**
 * Renders assistant markdown using `fx`'s monochrome-first block & inline styling:
 * sanitized text, word-boundary wrapping, headings, `•` lists, `☐`/`✓` tasks,
 * `│` blockquotes, fenced code blocks, aligned pipe tables, and `───` rules.
 */
export function MarkdownView({
  content,
  wrap,
}: {
  content: string;
  wrap?: "wrap" | "truncate-end";
}): React.JSX.Element {
  const { columns } = useWindowSize();
  const terminalWidth = Math.max(40, columns ?? 80);
  // Match `fx` `gutterWidth(cols)`: 2-column left gutter for assistant prose.
  const gutter = terminalWidth >= 20 ? 2 : 0;
  const contentWidth = Math.max(20, terminalWidth - gutter);
  const cleanContent = sanitizeModelText(content).replace(/^\n+|\n+$/g, "");
  const lines = cleanContent.split("\n");
  const elements: React.JSX.Element[] = [];

  let inFence = false;
  let fenceIndent = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    const fenceMatch = FENCE_RE.exec(line);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceIndent = fenceMatch[1] ?? "";
        const lang = fenceMatch[2]?.trim();
        if (lang) {
          elements.push(
            <Text key={i} color={FX_THEME.muted} wrap={wrap}>
              {`${fenceIndent}  ${lang}`}
            </Text>,
          );
        }
      } else {
        inFence = false;
        fenceIndent = "";
      }
      continue;
    }

    if (inFence) {
      elements.push(
        <Text key={i} color={FX_THEME.bright} wrap={wrap}>
          {`${fenceIndent}  ${line}`}
        </Text>,
      );
      continue;
    }

    // Contiguous Markdown pipe table
    if (TABLE_ROW_RE.test(line)) {
      const tableLines: string[] = [line];
      while (i + 1 < lines.length && TABLE_ROW_RE.test(lines[i + 1]!)) {
        i++;
        tableLines.push(lines[i]!);
      }
      elements.push(renderTableBlock(tableLines, i, contentWidth));
      continue;
    }

    if (HR_RE.test(line)) {
      elements.push(
        <Text key={i} color={FX_THEME.divider} wrap={wrap}>
          {"─".repeat(Math.min(60, contentWidth))}
        </Text>,
      );
      continue;
    }

    const headingMatch = HEADING_RE.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const body = headingMatch[2]!;
      const isDim = level >= 4;
      const isUnderline = level === 1 || level === 3 || level === 5;
      const isBold = level === 1 || level === 2 || level === 4;
      elements.push(
        <WrappedInlineText
          key={i}
          text={body}
          width={contentWidth}
          baseBold={isBold}
          underlineAll={isUnderline}
          color={isDim ? FX_THEME.muted : FX_THEME.bright}
          wrap={wrap}
        />,
      );
      continue;
    }

    const bqMatch = BLOCKQUOTE_RE.exec(line);
    if (bqMatch) {
      const indent = bqMatch[1] ?? "";
      const depth = (bqMatch[2] ?? "").replace(/[^>]/g, "").length;
      const body = bqMatch[3] ?? "";
      const bar = `${indent}${"│ ".repeat(depth)}`;
      elements.push(
        <WrappedInlineText
          key={i}
          text={body}
          width={contentWidth}
          firstPrefix={bar}
          firstPrefixColor={FX_THEME.divider}
          contPrefix={bar}
          contPrefixColor={FX_THEME.divider}
          color={FX_THEME.muted}
          wrap={wrap}
        />,
      );
      continue;
    }

    const taskMatch = TASK_LIST_RE.exec(line);
    if (taskMatch) {
      const indent = taskMatch[1] ?? "";
      const done = taskMatch[2]!.toLowerCase() === "x";
      const body = taskMatch[3] ?? "";
      elements.push(
        <WrappedInlineText
          key={i}
          text={body}
          width={contentWidth}
          firstPrefix={`${indent}${done ? "✓" : "☐"} `}
          firstPrefixColor={done ? FX_THEME.subtle : FX_THEME.muted}
          contPrefix={`${indent}  `}
          color={done ? FX_THEME.muted : FX_THEME.text}
          wrap={wrap}
        />,
      );
      continue;
    }

    const ulMatch = UNORDERED_LIST_RE.exec(line);
    if (ulMatch) {
      const indent = ulMatch[1] ?? "";
      const body = ulMatch[2] ?? "";
      elements.push(
        <WrappedInlineText
          key={i}
          text={body}
          width={contentWidth}
          firstPrefix={`${indent}• `}
          firstPrefixColor={FX_THEME.muted}
          contPrefix={`${indent}  `}
          color={FX_THEME.text}
          wrap={wrap}
        />,
      );
      continue;
    }

    const olMatch = ORDERED_LIST_RE.exec(line);
    if (olMatch) {
      const indent = olMatch[1] ?? "";
      const num = olMatch[2]!;
      const body = olMatch[3] ?? "";
      const prefix = `${indent}${num}. `;
      elements.push(
        <WrappedInlineText
          key={i}
          text={body}
          width={contentWidth}
          firstPrefix={prefix}
          firstPrefixColor={FX_THEME.muted}
          contPrefix={" ".repeat(prefix.length)}
          color={FX_THEME.text}
          wrap={wrap}
        />,
      );
      continue;
    }

    if (line.trim().length === 0) {
      elements.push(<Text key={i}> </Text>);
      continue;
    }

    elements.push(
      <WrappedInlineText
        key={i}
        text={line}
        width={contentWidth}
        color={FX_THEME.text}
        wrap={wrap}
      />,
    );
  }

  return (
    <Box flexDirection="column" paddingLeft={gutter}>
      {elements}
    </Box>
  );
}

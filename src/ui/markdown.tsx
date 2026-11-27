import { Box, Text } from "ink";
import React from "react";
import { FX_THEME } from "./theme";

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
    // Escaped punctuation
    if (input[i] === "\\" && i + 1 < input.length && /[\\`*_{}[\]()#+\-.!~]/.test(input[i + 1]!)) {
      plain += input[i + 1]!;
      i += 2;
      continue;
    }

    // Inline code `...`
    if (input[i] === "`") {
      const closeIdx = input.indexOf("`", i + 1);
      if (closeIdx !== -1) {
        flushPlain();
        spans.push({ text: input.slice(i + 1, closeIdx), code: true, bold: baseBold });
        i = closeIdx + 1;
        continue;
      }
    }

    // Link [label](url)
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

    // Bold **...** or __...__
    if (
      (input.startsWith("**", i) || input.startsWith("__", i)) &&
      input.length > i + 4
    ) {
      const delim = input.slice(i, i + 2);
      const closeIdx = input.indexOf(delim, i + 2);
      if (closeIdx !== -1 && closeIdx > i + 2) {
        flushPlain();
        spans.push(...parseInlineSpans(input.slice(i + 2, closeIdx), true));
        i = closeIdx + 2;
        continue;
      }
    }

    // Strikethrough ~~...~~
    if (input.startsWith("~~", i)) {
      const closeIdx = input.indexOf("~~", i + 2);
      if (closeIdx !== -1 && closeIdx > i + 2) {
        flushPlain();
        spans.push({ text: input.slice(i + 2, closeIdx), strikethrough: true, bold: baseBold });
        i = closeIdx + 2;
        continue;
      }
    }

    // Italic *...* or _..._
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

function InlineText({
  text,
  baseBold = false,
  color = FX_THEME.text,
  wrap,
}: {
  text: string;
  baseBold?: boolean;
  color?: string;
  wrap?: "wrap" | "truncate-end";
}): React.JSX.Element {
  const spans = parseInlineSpans(text, baseBold);
  return (
    <Text color={color} wrap={wrap}>
      {spans.map((span, idx) => (
        <Text
          key={idx}
          bold={span.bold}
          italic={span.italic}
          underline={span.underline}
          strikethrough={span.strikethrough}
          color={span.code ? FX_THEME.bright : span.dim ? FX_THEME.muted : color}
        >
          {span.text}
        </Text>
      ))}
    </Text>
  );
}

const FENCE_RE = /^(\s*)```([a-zA-Z0-9_+-]*)\s*$/;
const HEADING_RE = /^(#{1,6})\s+(.+)$/;
const HR_RE = /^\s*(?:-{3,}|\*{3,}|_{3,})\s*$/;
const BLOCKQUOTE_RE = /^(\s*)((?:>\s*)+)(.*)$/;
const TASK_LIST_RE = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const UNORDERED_LIST_RE = /^(\s*)[-*+]\s+(.*)$/;
const ORDERED_LIST_RE = /^(\s*)(\d+)\.\s+(.*)$/;

/**
 * Renders assistant markdown using `fx`'s monochrome-first block & inline styling
 * (headings, `•` lists, `☐`/`✓` tasks, `│` blockquotes, fenced code blocks, and `───` rules).
 */
export function MarkdownView({
  content,
  wrap,
}: {
  content: string;
  wrap?: "wrap" | "truncate-end";
}): React.JSX.Element {
  const lines = content.split("\n");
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

    if (HR_RE.test(line)) {
      elements.push(
        <Text key={i} color={FX_THEME.divider} wrap={wrap}>
          {"─".repeat(60)}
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
        <Text
          key={i}
          bold={isBold}
          underline={isUnderline}
          color={isDim ? FX_THEME.muted : FX_THEME.bright}
          wrap={wrap}
        >
          <InlineText
            text={body}
            baseBold={isBold}
            color={isDim ? FX_THEME.muted : FX_THEME.bright}
            wrap={wrap}
          />
        </Text>,
      );
      continue;
    }

    const bqMatch = BLOCKQUOTE_RE.exec(line);
    if (bqMatch) {
      const indent = bqMatch[1] ?? "";
      const depth = (bqMatch[2] ?? "").replace(/[^>]/g, "").length;
      const body = bqMatch[3] ?? "";
      elements.push(
        <Box key={i} flexDirection="row">
          <Text color={FX_THEME.divider}>{`${indent}${"│ ".repeat(depth)}`}</Text>
          <InlineText text={body} color={FX_THEME.muted} wrap={wrap} />
        </Box>,
      );
      continue;
    }

    const taskMatch = TASK_LIST_RE.exec(line);
    if (taskMatch) {
      const indent = taskMatch[1] ?? "";
      const done = taskMatch[2]!.toLowerCase() === "x";
      const body = taskMatch[3] ?? "";
      elements.push(
        <Box key={i} flexDirection="row">
          <Text color={done ? FX_THEME.subtle : FX_THEME.muted}>
            {`${indent}${done ? "✓" : "☐"} `}
          </Text>
          <InlineText
            text={body}
            color={done ? FX_THEME.muted : FX_THEME.text}
            wrap={wrap}
          />
        </Box>,
      );
      continue;
    }

    const ulMatch = UNORDERED_LIST_RE.exec(line);
    if (ulMatch) {
      const indent = ulMatch[1] ?? "";
      const body = ulMatch[2] ?? "";
      elements.push(
        <Box key={i} flexDirection="row">
          <Text color={FX_THEME.muted}>{`${indent}• `}</Text>
          <InlineText text={body} color={FX_THEME.text} wrap={wrap} />
        </Box>,
      );
      continue;
    }

    const olMatch = ORDERED_LIST_RE.exec(line);
    if (olMatch) {
      const indent = olMatch[1] ?? "";
      const num = olMatch[2]!;
      const body = olMatch[3] ?? "";
      elements.push(
        <Box key={i} flexDirection="row">
          <Text color={FX_THEME.muted}>{`${indent}${num}. `}</Text>
          <InlineText text={body} color={FX_THEME.text} wrap={wrap} />
        </Box>,
      );
      continue;
    }

    if (line.trim().length === 0) {
      elements.push(<Text key={i}> </Text>);
      continue;
    }

    elements.push(<InlineText key={i} text={line} color={FX_THEME.text} wrap={wrap} />);
  }

  return <Box flexDirection="column">{elements}</Box>;
}

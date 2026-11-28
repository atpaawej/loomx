import { basename } from "node:path";
import { homedir } from "node:os";
import { Box, Text } from "ink";
import React from "react";
import type { ResolvedAgent } from "../agents/registry";
import type { Session, ToolCallRecord, ToolCallStatus, Turn } from "../types";
import { MarkdownView, sanitizeModelText } from "./markdown";
import { FX_THEME } from "./theme";

export type NoticeLevel = "info" | "success" | "warning" | "error";

export type ScrollbackEntry =
  | {
      id: string;
      kind: "banner";
      version: string;
      cwd: string;
      agents: ResolvedAgent[];
    }
  | {
      id: string;
      kind: "divider";
      label: string;
      detail?: string;
    }
  | {
      id: string;
      kind: "turn";
      turn: Turn;
    }
  | {
      id: string;
      kind: "tool_call";
      toolCall: ToolCallRecord;
    }
  | {
      id: string;
      kind: "diff";
      title: string;
      diff: string;
    }
  | {
      id: string;
      kind: "notice";
      level: NoticeLevel;
      text: string;
    };

const MAX_FAILED_OUTPUT_LINES = 3;

function formatFailedOutputLines(rawOutput?: string): string[] {
  if (!rawOutput) return [];
  const lines = sanitizeModelText(rawOutput)
    .split("\n")
    .map((l) => l.trimEnd())
    .filter(
      (l) =>
        l.trim().length > 0 &&
        !/^(Created At|Completed At|Command exited with code|Command output):/i.test(l.trim()),
    );
  return lines.slice(0, MAX_FAILED_OUTPUT_LINES);
}

function toolOutcomeMark(status: ToolCallStatus): { mark: string; color: string } | null {
  switch (status) {
    case "completed":
      return { mark: "✓", color: FX_THEME.subtle };
    case "failed":
      return { mark: "✗", color: FX_THEME.error };
    case "in_progress":
    case "pending":
      return { mark: "…", color: FX_THEME.muted };
    default:
      return null;
  }
}

function noticeStyle(level: NoticeLevel): { glyph: string; color: string } {
  switch (level) {
    case "success":
      return { glyph: "✓", color: FX_THEME.subtle };
    case "warning":
      return { glyph: "!", color: FX_THEME.subtle };
    case "error":
      return { glyph: "✕", color: FX_THEME.error };
    case "info":
    default:
      return { glyph: "·", color: FX_THEME.muted };
  }
}

/**
 * Renders colorized unified diffs without bounding boxes so native terminal text selection works cleanly.
 */
export function DiffView({
  diff,
  maxLines,
}: {
  diff: string;
  maxLines?: number;
}): React.JSX.Element {
  const allLines = diff.replace(/\n$/, "").split("\n");
  const truncated = maxLines !== undefined && maxLines >= 0 && allLines.length > maxLines;
  const lines = truncated ? allLines.slice(0, maxLines) : allLines;
  const hiddenCount = truncated ? allLines.length - maxLines : 0;
  return (
    <Box flexDirection="column" paddingLeft={2}>
      {lines.map((line, index) => {
        if (line.startsWith("+++") || line.startsWith("---")) {
          return (
            <Text key={index} bold color={FX_THEME.diffHeader}>
              {line}
            </Text>
          );
        }
        if (line.startsWith("@@")) {
          return (
            <Text key={index} color={FX_THEME.diffHunk}>
              {line}
            </Text>
          );
        }
        if (line.startsWith("+")) {
          return (
            <Text key={index} color={FX_THEME.diffAdded}>
              {line}
            </Text>
          );
        }
        if (line.startsWith("-")) {
          return (
            <Text key={index} color={FX_THEME.diffRemoved}>
              {line}
            </Text>
          );
        }
        return (
          <Text key={index} color={FX_THEME.muted}>
            {line}
          </Text>
        );
      })}
      {hiddenCount > 0 ? (
        <Text color={FX_THEME.muted}>{`… +${hiddenCount} more diff ${hiddenCount === 1 ? "line" : "lines"}`}</Text>
      ) : null}
    </Box>
  );
}

function shouldShowLocations(title: string, locations?: string[]): boolean {
  if (!locations || locations.length === 0) return false;
  const lowerTitle = title.toLowerCase();
  return locations.some((loc) => {
    const base = loc.split("/").pop()?.toLowerCase() ?? loc.toLowerCase();
    return !lowerTitle.includes(base);
  });
}

function shortenPath(raw: string, maxLen = 48): string {
  const home = homedir();
  let p = raw.startsWith(home) ? `~${raw.slice(home.length)}` : raw;
  if (p.length <= maxLen) return p;
  const parts = p.split("/").filter(Boolean);
  if (parts.length <= 2) return p;
  const tail = parts.slice(-2).join("/");
  return `…/${tail}`;
}

function cleanCommandText(raw: string): string {
  let cmd = raw.replace(/^(Ran|Running|Exited(?:\s+\d+)?)\s+/i, "").trim();
  // Strip leading `cd <dir> && ` (fx stripNoopCurrentDirectoryPrefix)
  cmd = cmd.replace(/^cd\s+(?:"[^"]+"|'[^']+'|\S+)\s*&&\s*/i, "");
  cmd = cmd.replace(/\s+2>\/dev\/null/g, "").replace(/\s+/g, " ").trim();
  return cmd.length > 100 ? `${cmd.slice(0, 97)}...` : cmd;
}

const BARE_TOOL_NAME_RE =
  /^(read|read_file|view|edit|edit_file|write|write_file|patch|glob|glob_files|grep|grep_files|search|find|bash|shell|run_command|terminal|fetch|web_fetch|web_search|list|ls)$/i;

function extractToolTargetFromInput(input: unknown): string | undefined {
  if (!input || typeof input !== "object") {
    return undefined;
  }
  const obj = input as Record<string, unknown>;
  const keys = [
    "filePath",
    "file_path",
    "path",
    "target_file",
    "command",
    "cmd",
    "pattern",
    "glob",
    "regex",
    "query",
    "url",
    "uri",
  ];
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) {
      return val.trim();
    }
  }
  return undefined;
}

function splitToolVerbAndTarget(toolCall: ToolCallRecord): { verb: string; target: string; isFile: boolean } {
  const raw = toolCall.title.trim();
  const toolName = (toolCall.name ?? "").trim();
  const isRunning = toolCall.status === "in_progress" || toolCall.status === "pending";
  const isFailed = toolCall.status === "failed";
  const bare = BARE_TOOL_NAME_RE.test(raw);
  const structuredTarget = toolCall.locations?.[0] ?? extractToolTargetFromInput(toolCall.input);

  if (
    toolCall.kind === "read" ||
    /^(File|Read|Reading|read_file|view)\b/i.test(raw) ||
    /^(read|read_file|view|list|ls)$/i.test(toolName)
  ) {
    const pathPart = bare
      ? (structuredTarget ?? raw)
      : raw.replace(/^(File|Read|Reading)\s+/i, "").trim();
    const verb =
      toolCall.kind === "edit"
        ? isRunning
          ? "Editing"
          : "Edited"
        : isRunning
          ? "Reading"
          : "Read";
    return { verb, target: basename(pathPart) || pathPart, isFile: true };
  }

  if (
    toolCall.kind === "edit" ||
    /^(Edit|Edited|Editing|edit_file|write|write_file|patch)\b/i.test(raw) ||
    /^(edit|edit_file|write|write_file|patch)$/i.test(toolName)
  ) {
    const pathPart = bare
      ? (structuredTarget ?? raw)
      : raw.replace(/^(Edit|Edited|Editing|Write|Wrote|Writing)\s+/i, "").trim();
    return {
      verb: isRunning ? "Editing" : "Edited",
      target: basename(pathPart) || pathPart,
      isFile: true,
    };
  }

  if (toolCall.kind === "delete") {
    const pathPart = bare ? (structuredTarget ?? raw) : raw.replace(/^(Delete|Deleted|Deleting|Remove)\s+/i, "").trim();
    return { verb: isRunning ? "Deleting" : "Deleted", target: basename(pathPart) || pathPart, isFile: true };
  }

  if (toolCall.kind === "move") {
    const pathPart = bare ? (structuredTarget ?? raw) : raw.replace(/^(Move|Moved|Moving|Rename)\s+/i, "").trim();
    return { verb: isRunning ? "Moving" : "Moved", target: basename(pathPart) || pathPart, isFile: true };
  }

  if (
    toolCall.kind === "execute" ||
    /^(bash|shell|run_command|terminal)$/i.test(raw) ||
    /^(bash|shell|run_command|terminal)$/i.test(toolName)
  ) {
    const cmd = cleanCommandText(bare ? (structuredTarget ?? raw) : raw);
    const verb = isFailed ? "Exited" : isRunning ? "Running" : "Ran";
    return { verb, target: cmd, isFile: false };
  }

  if (
    toolCall.kind === "search" ||
    /^(glob|glob_files|grep|grep_files|search|find|web_search)$/i.test(raw) ||
    /^(glob|glob_files|grep|grep_files|search|find|web_search|search_web)$/i.test(toolName)
  ) {
    const q = bare
      ? (structuredTarget ?? raw)
      : raw.replace(/^(Matched|Searched|Searching)\s+/i, "").trim();
    return { verb: isRunning ? "Searching" : "Matched", target: q, isFile: false };
  }

  if (
    toolCall.kind === "fetch" ||
    /^(fetch|web_fetch)$/i.test(raw) ||
    /^(fetch|web_fetch|fetch_content|read_url)$/i.test(toolName)
  ) {
    const target = bare ? (structuredTarget ?? raw) : raw;
    return { verb: isRunning ? "Fetching" : "Fetched", target: shortenPath(target), isFile: false };
  }

  const resolved = bare && structuredTarget ? structuredTarget : raw;
  const shortened = resolved.replace(/(?:~|\.\.?)\/[^\s]+|\/[^\s]+/g, (m) => shortenPath(m));
  return { verb: "", target: shortened, isFile: false };
}

function computeDiffStats(diff?: string): { added: number; removed: number } | null {
  if (!diff) return null;
  let added = 0;
  let removed = 0;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) added++;
    else if (line.startsWith("-") && !line.startsWith("---")) removed++;
  }
  if (added === 0 && removed === 0) return null;
  return { added, removed };
}

type WorkKind =
  | "edits"
  | "subagents"
  | "commands"
  | "mcp"
  | "web_pages"
  | "web_searches"
  | "reads"
  | "searches"
  | "other_calls";

const WORK_KIND_ORDER: readonly WorkKind[] = [
  "edits",
  "subagents",
  "commands",
  "mcp",
  "web_pages",
  "web_searches",
  "reads",
  "searches",
  "other_calls",
];

function classifyWorkKind(tc: ToolCallRecord): WorkKind {
  if (tc.kind === "edit" || tc.kind === "delete" || tc.kind === "move") return "edits";
  if (tc.kind === "execute") return "commands";
  if (tc.kind === "read") return "reads";
  if (tc.kind === "search") return "searches";
  if (tc.kind === "fetch") return "web_pages";
  const lower = `${tc.name ?? ""} ${tc.title}`.toLowerCase();
  if (/\bmcp\b|mcp__/i.test(lower)) return "mcp";
  if (/subagent|delegate|invoke_subagent/i.test(lower)) return "subagents";
  if (/web_search|search_web/i.test(lower)) return "web_searches";
  if (/fetch_content|read_url|web_page|web_fetch|fetch/i.test(lower)) return "web_pages";
  if (/^(edit|write|patch)/i.test(lower)) return "edits";
  if (/^(bash|shell|run_command|terminal)\b/i.test(lower)) return "commands";
  if (/^(read|view|list|ls)\b/i.test(lower)) return "reads";
  if (/^(glob|grep|find|search)\b/i.test(lower)) return "searches";
  return "other_calls";
}

function workPhrase(kind: WorkKind, count: number, anyRunning: boolean): string {
  const one = count === 1;
  switch (kind) {
    case "edits":
      if (anyRunning) return one ? "editing a file" : "editing files";
      return one ? "edited a file" : "edited files";
    case "subagents":
      if (anyRunning) return one ? "running a subagent" : "running subagents";
      return one ? "used a subagent" : "used subagents";
    case "commands":
      if (anyRunning) return one ? "running a command" : "running commands";
      return one ? "ran a command" : "ran commands";
    case "mcp":
      return one ? "used an MCP tool" : "used MCP tools";
    case "web_pages":
      return one ? "read a web page" : "read web pages";
    case "web_searches":
      return "searched the web";
    case "reads":
      if (anyRunning) return one ? "reading a file" : "reading files";
      return one ? "read a file" : "read files";
    case "searches":
      return anyRunning ? "searching" : "searched";
    case "other_calls":
      return one ? "used a tool" : "used tools";
  }
}

/**
 * Builds an `fx`-style `StoryHeader` ("Edited a file, ran commands" / "Read files, ran commands"),
 * ordering edits first, then remaining kinds by count descending, up to 3 parts + ", and more".
 */
function buildStoryHeader(toolCalls: ToolCallRecord[]): string {
  const tally = new Map<WorkKind, { count: number; running: boolean }>();
  for (const tc of toolCalls) {
    const kind = classifyWorkKind(tc);
    const isRunning = tc.status === "in_progress" || tc.status === "pending";
    const prev = tally.get(kind);
    if (prev) {
      prev.count += 1;
      prev.running = prev.running || isRunning;
    } else {
      tally.set(kind, { count: 1, running: isRunning });
    }
  }

  const kinds = WORK_KIND_ORDER.filter((k) => tally.has(k));
  kinds.sort((a, b) => {
    if (a === "edits" && b !== "edits") return -1;
    if (b === "edits" && a !== "edits") return 1;
    const diff = tally.get(b)!.count - tally.get(a)!.count;
    if (diff !== 0) return diff;
    return WORK_KIND_ORDER.indexOf(a) - WORK_KIND_ORDER.indexOf(b);
  });

  if (kinds.length === 0) {
    return `${toolCalls.length} tool calls`;
  }

  const shown = kinds.slice(0, 3);
  const parts = shown.map((k) => {
    const entry = tally.get(k)!;
    return workPhrase(k, entry.count, entry.running);
  });
  if (kinds.length > 3) {
    parts.push("and more");
  }

  const first = parts[0]!;
  const capitalized = first.charAt(0).toUpperCase() + first.slice(1);
  return [capitalized, ...parts.slice(1)].join(", ");
}

function summarizeTurnFooter(toolCalls: ToolCallRecord[]): string | null {
  if (toolCalls.length === 0) return null;
  const reads = toolCalls.filter((tc) => tc.kind === "read").length;
  const edits = toolCalls.filter((tc) => tc.kind === "edit").length;
  const execs = toolCalls.filter((tc) => tc.kind === "execute").length;
  const parts: string[] = [];
  if (edits > 0) parts.push(`Edited ${edits} ${edits === 1 ? "file" : "files"}`);
  if (reads > 0) parts.push(`Explored ${reads} ${reads === 1 ? "file" : "files"}`);
  if (execs > 0) parts.push(`Ran ${execs} ${execs === 1 ? "command" : "commands"}`);
  if (parts.length === 0) {
    parts.push(`${toolCalls.length} tool ${toolCalls.length === 1 ? "call" : "calls"}`);
  }
  return parts.join(" · ");
}

function extractCommandSegments(title: string): string[] {
  const cleaned = cleanCommandText(title);
  // Split shell chains (`&&`, `||`, `;`, `|`) outside quotes into short command labels.
  const segments = cleaned.split(/\s*(?:&&|\|\||;|\|)\s*/).filter(Boolean);
  const labels: string[] = [];
  for (const seg of segments) {
    const tokens = seg.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0) continue;
    const first = tokens[0]!;
    const second = tokens[1];
    const label =
      second &&
      !second.startsWith("-") &&
      !second.includes("/") &&
      /^(git|bun|npm|pnpm|yarn|cargo|docker|kubectl)$/i.test(first)
        ? `${first} ${second}`
        : first;
    labels.push(label.length > 24 ? `${label.slice(0, 21)}...` : label);
  }
  return labels.length > 0 ? labels : [cleaned];
}

function shortReadLabel(toolCall: ToolCallRecord): string {
  const { target } = splitToolVerbAndTarget(toolCall);
  const firstPart = target.split(",")[0]?.trim() ?? target;
  return basename(firstPart) || firstPart;
}

interface CondensedRow {
  key: string;
  label: string;
  status: ToolCallStatus;
  toolCall?: ToolCallRecord;
}

function buildCondensedRows(toolCalls: ToolCallRecord[]): CondensedRow[] {
  const edits: ToolCallRecord[] = [];
  const reads: ToolCallRecord[] = [];
  const commands: ToolCallRecord[] = [];
  const others: ToolCallRecord[] = [];

  for (const tc of toolCalls) {
    if (tc.status === "failed" || tc.diff) {
      if (tc.kind === "edit") edits.push(tc);
      else others.push(tc);
      continue;
    }
    if (tc.kind === "edit") edits.push(tc);
    else if (tc.kind === "read") reads.push(tc);
    else if (tc.kind === "execute") commands.push(tc);
    else others.push(tc);
  }

  const rows: CondensedRow[] = [];

  for (const tc of edits) {
    const parts = splitToolVerbAndTarget(tc);
    rows.push({
      key: tc.id,
      label: parts.verb ? `${parts.verb} ${parts.target}` : parts.target,
      status: tc.status,
      toolCall: tc,
    });
  }

  const pushBucket = (bucket: ToolCallRecord[], kind: "read" | "execute") => {
    if (bucket.length === 0) return;
    if (bucket.length === 1) {
      const tc = bucket[0]!;
      const parts = splitToolVerbAndTarget(tc);
      if (kind === "execute") {
        const segs = extractCommandSegments(tc.title);
        if (segs.length >= 2) {
          const shown = segs.slice(0, 3).join(", ");
          const extra = segs.length > 3 ? ` +${segs.length - 3} more` : "";
          rows.push({
            key: tc.id,
            label: `${parts.verb} ${shown}${extra}`,
            status: tc.status,
          });
          return;
        }
      }
      rows.push({
        key: tc.id,
        label: parts.verb ? `${parts.verb} ${parts.target}` : parts.target,
        status: tc.status,
        toolCall: tc,
      });
      return;
    }
    const anyRunning = bucket.some(
      (s) => s.status === "in_progress" || s.status === "pending",
    );
    const status: ToolCallStatus = anyRunning ? "in_progress" : "completed";
    const verb =
      kind === "execute" ? (anyRunning ? "Running" : "Ran") : anyRunning ? "Reading" : "Read";
    const names =
      kind === "execute"
        ? bucket.flatMap((s) => extractCommandSegments(s.title))
        : bucket.map((s) => shortReadLabel(s));
    const shown = names.slice(0, 3).join(", ");
    const extra = names.length > 3 ? ` +${names.length - 3} more` : "";
    rows.push({
      key: `condensed-${kind}-${bucket.length}`,
      label: `${verb} ${shown}${extra}`,
      status,
    });
  };

  pushBucket(reads, "read");
  pushBucket(commands, "execute");

  for (const tc of others) {
    const parts = splitToolVerbAndTarget(tc);
    rows.push({
      key: tc.id,
      label: parts.verb ? `${parts.verb} ${parts.target}` : parts.target,
      status: tc.status,
      toolCall: tc,
    });
  }

  return rows;
}

/**
 * Renders a single `fx`-style tool-call row (`● <title> +N -M ✓/✗` or tree branch `├`/`└ <title>`)
 * with optional unified diff and bounded output.
 */
export function ToolCallView({
  toolCall,
  prefix = "●",
  maxDiffLines,
}: {
  toolCall: ToolCallRecord;
  prefix?: "●" | "├" | "└";
  maxDiffLines?: number;
}): React.JSX.Element {
  const outcome = toolOutcomeMark(toolCall.status);
  // Match `fx`: completed/running tool calls stay 1-line (+ diff for edits);
  // only failed calls show a brief 1-3 line error snippet.
  const failedLines =
    toolCall.status === "failed" ? formatFailedOutputLines(toolCall.output) : [];

  const isTreeRow = prefix !== "●";
  const { verb, target, isFile } = splitToolVerbAndTarget(toolCall);
  const showLocs = !isFile && shouldShowLocations(toolCall.title, toolCall.locations);
  const diffStats = computeDiffStats(toolCall.diff);
  const isRunning = toolCall.status === "in_progress" || toolCall.status === "pending";
  const showCheckmark =
    toolCall.status === "failed" ||
    isRunning ||
    (!isTreeRow && outcome !== null && (toolCall.kind === "execute" || toolCall.kind === "edit"));

  return (
    <Box flexDirection="column" marginBottom={0}>
      <Text wrap="truncate-end">
        <Text color={isTreeRow ? FX_THEME.divider : FX_THEME.bright}>{`${prefix} `}</Text>
        {verb ? <Text color={FX_THEME.muted}>{`${verb} `}</Text> : null}
        <Text color={FX_THEME.subtle} underline={isFile}>
          {target}
        </Text>
        {showLocs ? (
          <Text color={FX_THEME.muted}>
            {` ${toolCall.locations!.map((l) => shortenPath(l)).join(", ")}`}
          </Text>
        ) : null}
        {diffStats ? (
          <>
            {diffStats.added > 0 ? (
              <Text color={FX_THEME.diffAdded}>{` +${diffStats.added}`}</Text>
            ) : null}
            {diffStats.removed > 0 ? (
              <Text color={FX_THEME.diffRemoved}>{` -${diffStats.removed}`}</Text>
            ) : null}
          </>
        ) : null}
        {showCheckmark && outcome ? (
          <Text color={outcome.color} bold={toolCall.status === "failed"}>
            {` ${outcome.mark}`}
          </Text>
        ) : null}
      </Text>
      {toolCall.diff && (maxDiffLines === undefined || maxDiffLines > 0) ? (
        <DiffView diff={toolCall.diff} maxLines={maxDiffLines} />
      ) : null}
      {failedLines.length > 0 ? (
        <Box flexDirection="column" paddingLeft={2}>
          {failedLines.map((line, idx) => (
            <Text key={idx} color={FX_THEME.muted} wrap="truncate-end">
              {line}
            </Text>
          ))}
        </Box>
      ) : null}
    </Box>
  );
}

/**
 * Renders 1 or more tool calls in `fx`'s grouped `●` / `├` / `└` tree format
 * with condensed runs for consecutive read/execute calls.
 */
export function ToolCallGroupView({
  toolCalls,
  maxRows,
  maxDiffLines,
}: {
  toolCalls: ToolCallRecord[];
  maxRows?: number;
  maxDiffLines?: number;
}): React.JSX.Element | null {
  if (toolCalls.length === 0) {
    return null;
  }
  if (toolCalls.length === 1) {
    return <ToolCallView toolCall={toolCalls[0]!} prefix="●" maxDiffLines={maxDiffLines} />;
  }

  const failedCount = toolCalls.filter((tc) => tc.status === "failed").length;
  const allCompleted = toolCalls.every((tc) => tc.status === "completed");
  const summaryTitle = buildStoryHeader(toolCalls);
  const allRows = buildCondensedRows(toolCalls);

  let visibleRows = allRows;
  let overflowCount = 0;
  if (maxRows !== undefined && maxRows >= 1 && allRows.length > maxRows) {
    const keep = Math.max(0, maxRows - 1);
    overflowCount = allRows.length - keep;
    visibleRows = allRows.slice(0, keep);
  }

  return (
    <Box flexDirection="column">
      <Text wrap="truncate-end">
        <Text color={FX_THEME.bright}>● </Text>
        <Text color={FX_THEME.subtle}>{summaryTitle}</Text>
        {allCompleted ? <Text color={FX_THEME.subtle}> ✓</Text> : null}
        {failedCount > 0 ? (
          <Text color={FX_THEME.error}> · {failedCount} failed</Text>
        ) : null}
      </Text>
      {visibleRows.map((row, idx) => {
        const isLast = idx === visibleRows.length - 1 && overflowCount === 0;
        const prefix = isLast ? "└" : "├";
        if (row.toolCall) {
          return (
            <ToolCallView
              key={row.key}
              toolCall={row.toolCall}
              prefix={prefix}
              maxDiffLines={maxDiffLines}
            />
          );
        }
        return (
          <Text key={row.key} wrap="truncate-end">
            <Text color={FX_THEME.divider}>{`${prefix} `}</Text>
            <Text color={FX_THEME.subtle}>{row.label}</Text>
            {row.status === "failed" ? (
              <Text color={FX_THEME.error} bold>
                {" ✗"}
              </Text>
            ) : row.status === "in_progress" || row.status === "pending" ? (
              <Text color={FX_THEME.muted}>{" …"}</Text>
            ) : null}
          </Text>
        );
      })}
      {overflowCount > 0 ? (
        <Text wrap="truncate-end">
          <Text color={FX_THEME.divider}>{"└ "}</Text>
          <Text color={FX_THEME.muted}>{`+${overflowCount} more`}</Text>
        </Text>
      ) : null}
    </Box>
  );
}

/**
 * Renders live reasoning tail while streaming, or a compact 1-line summary once finished.
 */
export function ThoughtTailView({
  thought,
  active,
  maxLines = 3,
}: {
  thought: string;
  active: boolean;
  maxLines?: number;
}): React.JSX.Element | null {
  const lines = sanitizeModelText(thought)
    .split("\n")
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0);
  if (lines.length === 0) {
    return null;
  }

  if (!active) {
    return (
      <Text color={FX_THEME.muted} wrap="truncate-end">
        {`· Thought (${lines.length} ${lines.length === 1 ? "line" : "lines"})`}
      </Text>
    );
  }

  const tail = lines.slice(-Math.max(1, maxLines));
  return (
    <Box flexDirection="column">
      <Text color={FX_THEME.muted} italic wrap="truncate-end">
        · Thinking
      </Text>
      {tail.map((line, idx) => (
        <Box key={idx} paddingLeft={2}>
          <Text color={FX_THEME.muted} italic wrap="truncate-end">
            {line}
          </Text>
        </Box>
      ))}
    </Box>
  );
}

/**
 * Formats a session-switch divider label for scrollback replay.
 */
export function formatSessionDividerLabel(session: Session, index: number): string {
  const wt = session.worktreeBranch ? ` [wt:${session.worktreeBranch}]` : "";
  return `#${index + 1} ${session.title} · ${session.activeAgentId}/${session.activeModelId}${wt}`;
}

/**
 * Renders a single immutable scrollback item inside Ink's `<Static>` log using `fx` styling.
 */
export function ScrollbackItem({ item }: { item: ScrollbackEntry }): React.JSX.Element {
  switch (item.kind) {
    case "banner": {
      return (
        <Box flexDirection="row" marginBottom={1}>
          <Text bold color={FX_THEME.bright}>
            loomx
          </Text>
          <Text color={FX_THEME.muted}> v{item.version} · Run /help for commands</Text>
        </Box>
      );
    }

    case "divider": {
      return (
        <Box flexDirection="row" marginTop={1} marginBottom={1} gap={1}>
          <Text color={FX_THEME.divider}>──</Text>
          <Text bold color={FX_THEME.subtle}>
            {item.label}
          </Text>
          {item.detail ? <Text color={FX_THEME.muted}>{item.detail}</Text> : null}
          <Text color={FX_THEME.divider}>────────────</Text>
        </Box>
      );
    }

    case "turn": {
      const { turn } = item;
      if (turn.role === "user") {
        const lines = turn.content.split("\n");
        return (
          <Box flexDirection="column" marginBottom={1}>
            {lines.map((line, idx) => (
              <Box key={idx} flexDirection="row">
                <Text color={FX_THEME.bright}>┃ </Text>
                <Text bold color={FX_THEME.bright}>
                  {line}
                </Text>
              </Box>
            ))}
          </Box>
        );
      }

      if (turn.role === "system") {
        return (
          <Box paddingLeft={2} marginBottom={1}>
            <Text color={FX_THEME.muted}>{turn.content}</Text>
          </Box>
        );
      }

      const turnFooter = summarizeTurnFooter(turn.toolCalls);
      if (turn.segments && turn.segments.length > 0) {
        return (
          <Box flexDirection="column" marginBottom={1}>
            {turn.segments.map((seg, idx) => {
              const hasNext = idx < turn.segments!.length - 1 || Boolean(turnFooter);
              if (seg.type === "thought") {
                return (
                  <Box key={idx} flexDirection="column" marginBottom={hasNext ? 1 : 0}>
                    <ThoughtTailView thought={seg.text} active={false} />
                  </Box>
                );
              }
              if (seg.type === "tools") {
                return (
                  <Box key={idx} flexDirection="column" marginBottom={hasNext ? 1 : 0}>
                    <ToolCallGroupView toolCalls={seg.toolCalls} />
                  </Box>
                );
              }
              return (
                <Box key={idx} flexDirection="column" marginBottom={hasNext ? 1 : 0}>
                  <MarkdownView content={seg.text} />
                </Box>
              );
            })}
            {turnFooter ? <Text color={FX_THEME.muted}>{turnFooter}</Text> : null}
          </Box>
        );
      }

      return (
        <Box flexDirection="column" marginBottom={1}>
          {turn.toolCalls.length > 0 ? (
            <Box flexDirection="column" marginBottom={turn.content ? 1 : 0}>
              <ToolCallGroupView toolCalls={turn.toolCalls} />
            </Box>
          ) : null}
          {turn.content ? <MarkdownView content={turn.content} /> : null}
          {turnFooter ? (
            <Box marginTop={turn.content ? 1 : 0}>
              <Text color={FX_THEME.muted}>{turnFooter}</Text>
            </Box>
          ) : null}
        </Box>
      );
    }

    case "tool_call":
      return (
        <Box flexDirection="column" marginBottom={1}>
          <ToolCallView toolCall={item.toolCall} />
        </Box>
      );

    case "diff":
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text bold color={FX_THEME.bright}>
              diff
            </Text>
            <Text color={FX_THEME.muted}>·</Text>
            <Text bold color={FX_THEME.subtle}>
              {item.title}
            </Text>
          </Box>
          <DiffView diff={item.diff} />
        </Box>
      );

    case "notice": {
      const { glyph, color } = noticeStyle(item.level);
      const lines = item.text.split("\n");
      const textColor = item.level === "error" ? FX_THEME.error : FX_THEME.subtle;
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Box flexDirection="row" gap={1}>
            <Text color={color} bold={item.level === "error"}>
              {glyph}
            </Text>
            <Text color={textColor}>{lines[0] ?? ""}</Text>
          </Box>
          {lines.slice(1).map((line, idx) => (
            <Box key={idx} paddingLeft={2}>
              <Text color={textColor}>{line}</Text>
            </Box>
          ))}
        </Box>
      );
    }
  }
}

import { Box, Text, useWindowSize } from "ink";
import React from "react";

/**
 * Monochrome-first `fx_dark` palette matching `vercel-labs/fx` (`src/core/shared/theme.zig`).
 * Uses xterm-256 grayscale indices for UI chrome and reserves semantic colors
 * strictly for diffs and errors.
 */
export const FX_THEME = {
  divider: "#585858", // xterm-256 240
  muted: "#8a8a8a", // xterm-256 245
  text: "#bcbcbc", // xterm-256 250
  subtle: "#d0d0d0", // xterm-256 252
  bright: "#eeeeee", // xterm-256 255
  diffAdded: "green",
  diffRemoved: "red",
  diffHeader: "yellow",
  diffHunk: "cyan",
  error: "red",
} as const;

/**
 * Renders a full-width horizontal rule (`───...`) in `fx`'s `240` divider gray.
 */
export function HorizontalRule({ maxWidth }: { maxWidth?: number }): React.JSX.Element {
  const { columns } = useWindowSize();
  const width = Math.max(10, maxWidth ?? columns ?? 80);
  return <Text color={FX_THEME.divider}>{"─".repeat(width)}</Text>;
}

export interface PanelTabsProps {
  title: string;
  tabs?: readonly string[];
  activeTabIndex?: number;
  rightText?: string;
  maxWidth?: number;
}

/**
 * Renders an `fx`-style inline panel header (`Commands 9  [All]  Session` + optional right-aligned count).
 */
export function PanelHeader({
  title,
  tabs,
  activeTabIndex = 0,
  rightText,
  maxWidth,
}: PanelTabsProps): React.JSX.Element {
  const { columns } = useWindowSize();
  const width = Math.max(20, maxWidth ?? columns ?? 80);
  const leftParts = [title, ...(tabs ?? []).map((t, i) => (i === activeTabIndex ? `[${t}]` : t))];
  const leftLen = leftParts.join("  ").length;
  const rightLen = rightText ? rightText.length : 0;
  const gap = Math.max(1, width - leftLen - rightLen);

  return (
    <Box flexDirection="row">
      <Text bold color={FX_THEME.bright}>
        {title}
      </Text>
      {tabs?.map((tab, idx) => {
        const isActive = idx === activeTabIndex;
        return (
          <React.Fragment key={tab}>
            <Text>  </Text>
            <Text bold={isActive} color={isActive ? FX_THEME.bright : FX_THEME.muted}>
              {isActive ? `[${tab}]` : tab}
            </Text>
          </React.Fragment>
        );
      })}
      {rightText ? (
        <>
          <Text>{" ".repeat(gap)}</Text>
          <Text color={FX_THEME.muted}>{rightText}</Text>
        </>
      ) : null}
    </Box>
  );
}

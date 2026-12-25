// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, h } from "preact";
import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { STALE_ACTIVITY_HINT_MS } from "../shared/constants.js";
import type { StatusDetailOutput } from "../shared/schema.js";
import { cleanSessionTitle } from "../shared/title.js";
import {
  codeBlock,
  DANGER_BUTTON,
  GHOST_BUTTON,
  NOTE,
  overflowMenu,
  pauseItem,
  type RenderCallbacks,
  SUMMARY,
  separator,
  statusGlyph,
} from "./elements.js";
import {
  basenameOf,
  formatCost,
  formatDuration,
  formatTokens,
  incarnationOf,
  isSettledTurn,
  isTerminalState,
  lastActivityAt,
  parseModel,
  STATE_LABELS,
} from "./helpers.js";

const COPY_FEEDBACK_MS = 4_000;

export interface TurnDashboardProps {
  readonly heading: "h1" | "h2";
  readonly titleID: string;
  readonly detail: StatusDetailOutput;
  /** The turn's Markdown prose, which Copy puts on the clipboard. */
  readonly prose: string;
  readonly raw: boolean;
  readonly paused: boolean;
  /** Updates still run, so they can be paused. */
  readonly pausable: boolean;
  readonly stopping: boolean;
  readonly nowMs: number;
  readonly callbacks: RenderCallbacks;
}

function selectContents(node: Node): void {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** One structured key-value cell in the live status dashboard. */
function metricCell(label: string, value: ComponentChild, title?: string): ComponentChild {
  return h(
    "div",
    { key: label, class: "flex min-w-0 flex-col gap-0.5" },
    h("dt", { class: "text-xs text-fg-secondary" }, label),
    h("dd", { class: "min-w-0 truncate text-sm font-medium tabular-nums", title }, value),
  );
}

/** Full live session totals and session/workspace metadata (shared by side pane and inline card). */
export function usageGrid(detail: StatusDetailOutput): ComponentChild {
  const { tokens } = detail;
  const workspace = basenameOf(detail.directory);
  const entries = [
    ["Input", formatTokens(tokens.input)],
    ["Output", formatTokens(tokens.output)],
    ["Reasoning", formatTokens(tokens.reasoning)],
    ["Cache read", formatTokens(tokens.cacheRead)],
    ["Cache write", formatTokens(tokens.cacheWrite)],
    ["Cost", formatCost(detail.cost) ?? "Not reported"],
  ] as const;

  return h(
    "div",
    { class: "flex min-w-0 flex-col gap-3" },
    h(
      "section",
      { "aria-label": "Session total" },
      h(
        "dl",
        { class: "grid grid-cols-2 gap-x-4 gap-y-2.5 @[30rem]:grid-cols-3" },
        entries.map(([term, value]) => metricCell(term, value)),
      ),
    ),
    h(
      "dl",
      { class: "grid grid-cols-1 gap-2 border-t border-line-subtle pt-2.5 @[30rem]:grid-cols-2" },
      h(
        "div",
        { class: "flex min-w-0 flex-col gap-0.5" },
        h("dt", { class: "text-xs text-fg-secondary" }, "Session"),
        h(
          "dd",
          { class: "min-w-0" },
          h("code", { class: "font-mono text-xs wrap-anywhere select-all" }, detail.sessionID),
        ),
      ),
      h(
        "div",
        { class: "flex min-w-0 flex-col gap-0.5" },
        h("dt", { class: "text-xs text-fg-secondary" }, "Workspace"),
        h(
          "dd",
          { class: "min-w-0 truncate font-mono text-xs", title: detail.directory },
          workspace,
        ),
      ),
    ),
  );
}

/** Full live session totals unfolded right inside the top status dashboard. */
function usageDetails(detail: StatusDetailOutput): ComponentChild {
  return h(
    "details",
    { class: "group/usage min-w-0 border-t border-line-subtle pt-2" },
    h(
      "summary",
      {
        class: `${SUMMARY} -mx-1.5 rounded-sm px-1.5 text-xs font-medium text-fg-secondary hover:bg-bg-primary hover:text-fg-primary`,
        "data-focus": "usage",
      },
      h("span", null, "Usage & session"),
      h(
        "span",
        { class: "ml-auto transition-transform group-open/usage:rotate-90", "aria-hidden": "true" },
        "›",
      ),
    ),
    h("div", { class: "pt-2.5" }, usageGrid(detail)),
  );
}

/** Shared clipboard write with keyboard-accessible manual fallback. */
function useCopyAction(prose: string, onAnnounce: RenderCallbacks["onAnnounce"]) {
  const [copied, setCopied] = useState<"clipboard" | "reader" | null>(null);
  const [manual, setManual] = useState(false);
  const source = useRef<HTMLPreElement>(null);
  const mounted = useRef(true);
  const shortcut = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘C" : "Ctrl+C";

  useLayoutEffect(() => {
    if (!copied) return;
    if (copied === "reader" && source.current) selectContents(source.current);
    const timer = setTimeout(() => setCopied(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(prose);
      if (!mounted.current) return;
      setManual(false);
      setCopied("clipboard");
      onAnnounce?.("Copied markdown");
    } catch {
      if (!mounted.current) return;
      setManual(true);
      setCopied("reader");
      onAnnounce?.(`Press ${shortcut} to copy the selected markdown`);
    }
  }

  let copyLabel = "Copy";
  if (copied) copyLabel = copied === "clipboard" ? "Copied" : `Press ${shortcut}`;
  return { copy, copyLabel, manual, source };
}

/**
 * Top control bar and live subagent status dashboard (DESIGN.md §5). Shows title, state, turn
 * actions, provider/model/effort, elapsed time, live token/cost totals, and expandable usage and
 * session details before the prompt and trace.
 */
export function TurnDashboard(props: TurnDashboardProps): ComponentChild {
  const { heading, titleID, detail, prose, raw, paused, pausable, stopping, nowMs, callbacks } =
    props;
  const { copy, copyLabel, manual, source } = useCopyAction(prose, callbacks.onAnnounce);

  const { sessionID, messageID, state, turnToken: token } = detail;
  const incarnation = incarnationOf(detail);
  const stopKey = `stop:${sessionID}:${messageID}:${incarnation}`;
  const end = isTerminalState(state) ? (detail.completedAt ?? detail.updatedAt) : nowMs;
  const elapsed = formatDuration(end - detail.startedAt);
  const silent = state === "running" && !detail.retry ? nowMs - lastActivityAt(detail) : 0;
  const parsed = parseModel(detail.model);
  const totalTokens = Object.values(detail.tokens).reduce((sum, count) => sum + count, 0);
  const formattedCost = formatCost(detail.cost);

  return h(
    "div",
    { class: "flex min-w-0 flex-col gap-3" },
    h(
      "header",
      { class: "flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-2" },
      h(
        "div",
        { class: "flex min-w-0 grow basis-48 flex-col gap-1" },
        h(
          heading,
          {
            id: titleID,
            class: "min-w-0 text-md font-semibold wrap-anywhere",
            tabIndex: -1,
            "data-focus-fallback": "",
          },
          cleanSessionTitle(detail.title) || sessionID,
        ),
        h(
          "div",
          { class: "flex flex-wrap items-center gap-x-3 gap-y-1 text-sm" },
          h(
            "span",
            { class: "inline-flex items-center gap-1.5 font-medium" },
            statusGlyph(state),
            STATE_LABELS[state],
          ),
          detail.queued ? [separator(), h("span", { class: NOTE }, "Queued")] : null,
          silent >= STALE_ACTIVITY_HINT_MS
            ? [
                separator(),
                h("span", { class: NOTE }, `No output for ${Math.floor(silent / 60_000)}m`),
              ]
            : null,
        ),
      ),
      h(
        "div",
        { class: "flex shrink-0 items-center gap-1" },
        prose
          ? h(
              "button",
              {
                type: "button",
                class: GHOST_BUTTON,
                "data-focus": "copy",
                onClick: () => void copy(),
              },
              copyLabel,
            )
          : null,
        !isSettledTurn(detail) && messageID
          ? h(
              "button",
              {
                key: stopKey,
                type: "button",
                class: DANGER_BUTTON,
                "aria-disabled": stopping ? "true" : "false",
                "data-focus": stopKey,
                onClick: () =>
                  stopping || callbacks.onStop?.({ sessionID, messageID, incarnation, token }),
              },
              stopping ? "Stopping…" : "Stop",
            )
          : null,
        overflowMenu("turn", [
          pausable ? pauseItem("turn", paused, callbacks) : null,
          prose
            ? h(
                "button",
                {
                  key: "raw",
                  type: "button",
                  class: `${GHOST_BUTTON} w-full justify-start text-fg-primary`,
                  "aria-pressed": raw ? "true" : "false",
                  "data-focus": "raw",
                  onClick: () => callbacks.onToggleRaw?.(),
                },
                raw ? h("span", { "aria-hidden": "true" }, "✓") : null,
                "Raw markdown",
              )
            : null,
        ]),
      ),
    ),
    manual ? codeBlock(prose, { key: "source", ref: source }) : null,
    h(
      "section",
      {
        class: "@container flex min-w-0 flex-col gap-3 rounded-md bg-bg-secondary px-4 py-3",
        "aria-label": "Subagent status",
        "data-dashboard": "",
      },
      h(
        "dl",
        { class: "grid grid-cols-[repeat(auto-fit,minmax(6.5rem,1fr))] gap-x-4 gap-y-2.5" },
        parsed.provider ? metricCell("Provider", parsed.provider, parsed.provider) : null,
        metricCell("Model", parsed.model, detail.model ?? parsed.model),
        parsed.effort ? metricCell("Effort", parsed.effort) : null,
        metricCell("Elapsed", h("span", { "data-elapsed": "" }, elapsed)),
        metricCell("Tokens", formatTokens(totalTokens)),
        formattedCost ? metricCell("Cost", formattedCost) : null,
      ),
      usageDetails(detail),
    ),
  );
}

/** One compact inline metric inside the inline card's status strip. */
function inlineMetric(label: string, value: ComponentChild, title?: string): ComponentChild {
  return h(
    "div",
    { key: label, class: "inline-flex min-w-0 items-center gap-1" },
    h("dt", { class: "sr-only" }, label),
    h("dd", { class: "min-w-0 truncate", title }, value),
  );
}

/**
 * Compact header band for an inline chat card: tinted surface with bottom hairline, 2-line title,
 * right-aligned actions (`Stop` while active, `Copy` once settled, `⋯` always last), and a single
 * compact status line.
 */
export function InlineCardHeader(props: Omit<TurnDashboardProps, "heading">): ComponentChild {
  const { titleID, detail, prose, raw, paused, pausable, stopping, nowMs, callbacks } = props;
  const { copy, copyLabel, manual, source } = useCopyAction(prose, callbacks.onAnnounce);

  const { sessionID, messageID, state, turnToken: token } = detail;
  const settled = isSettledTurn(detail);
  const incarnation = incarnationOf(detail);
  const stopKey = `stop:${sessionID}:${messageID}:${incarnation}`;
  const end = isTerminalState(state) ? (detail.completedAt ?? detail.updatedAt) : nowMs;
  const elapsed = formatDuration(end - detail.startedAt);
  const silent = state === "running" && !detail.retry ? nowMs - lastActivityAt(detail) : 0;
  const parsed = parseModel(detail.model);
  const modelLabel = parsed.effort ? `${parsed.model} (${parsed.effort})` : parsed.model;
  const totalTokens = Object.values(detail.tokens).reduce((sum, count) => sum + count, 0);
  const formattedCost = formatCost(detail.cost);

  return h(
    "header",
    {
      class: "flex min-w-0 flex-col gap-2 border-b border-line-primary bg-bg-secondary px-4 py-3",
      "data-card-header": "",
    },
    h(
      "div",
      { class: "flex min-w-0 items-start justify-between gap-3" },
      h(
        "h1",
        {
          id: titleID,
          class: "min-w-0 grow line-clamp-2 text-md font-semibold wrap-anywhere",
          tabIndex: -1,
          "data-focus-fallback": "",
        },
        cleanSessionTitle(detail.title) || sessionID,
      ),
      h(
        "div",
        { class: "flex shrink-0 items-center gap-1" },
        !settled && messageID
          ? h(
              "button",
              {
                key: stopKey,
                type: "button",
                class: DANGER_BUTTON,
                "aria-disabled": stopping ? "true" : "false",
                "data-focus": stopKey,
                onClick: () =>
                  stopping || callbacks.onStop?.({ sessionID, messageID, incarnation, token }),
              },
              stopping ? "Stopping…" : "Stop",
            )
          : null,
        settled && prose
          ? h(
              "button",
              {
                type: "button",
                class: GHOST_BUTTON,
                "data-focus": "copy",
                onClick: () => void copy(),
              },
              copyLabel,
            )
          : null,
        overflowMenu("turn", [
          pausable ? pauseItem("turn", paused, callbacks) : null,
          !settled && prose
            ? h(
                "button",
                {
                  key: "copy-menu",
                  type: "button",
                  class: `${GHOST_BUTTON} w-full justify-start text-fg-primary`,
                  "data-focus": "copy",
                  onClick: () => void copy(),
                },
                copyLabel === "Copy" ? "Copy markdown" : copyLabel,
              )
            : null,
          prose
            ? h(
                "button",
                {
                  key: "raw",
                  type: "button",
                  class: `${GHOST_BUTTON} w-full justify-start text-fg-primary`,
                  "aria-pressed": raw ? "true" : "false",
                  "data-focus": "raw",
                  onClick: () => callbacks.onToggleRaw?.(),
                },
                raw ? h("span", { "aria-hidden": "true" }, "✓") : null,
                "Raw markdown",
              )
            : null,
        ]),
      ),
    ),
    h(
      "dl",
      {
        class:
          "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-secondary tabular-nums",
        "aria-label": "Subagent status",
        "data-dashboard": "",
      },
      inlineMetric(
        "Status",
        h(
          "span",
          { class: "inline-flex items-center gap-1.5 font-medium text-fg-primary" },
          statusGlyph(state),
          STATE_LABELS[state],
        ),
      ),
      detail.queued ? [separator(), inlineMetric("Queue", "Queued")] : null,
      silent >= STALE_ACTIVITY_HINT_MS
        ? [separator(), inlineMetric("Activity", `No output for ${Math.floor(silent / 60_000)}m`)]
        : null,
      separator(),
      inlineMetric("Model", modelLabel, detail.model ?? modelLabel),
      separator(),
      inlineMetric("Elapsed", h("span", { "data-elapsed": "" }, elapsed)),
      separator(),
      inlineMetric("Tokens", `${formatTokens(totalTokens)} tokens`),
      formattedCost ? [separator(), inlineMetric("Cost", formattedCost)] : null,
    ),
    manual ? codeBlock(prose, { key: "source", ref: source }) : null,
  );
}

/** Matching header band while `start` is waiting for its first snapshot (prevents remount jump). */
export function InlinePlaceholderHeader(props: {
  readonly titleID: string;
  readonly title: string;
  readonly statusLabel: string;
}): ComponentChild {
  return h(
    "header",
    {
      class: "flex min-w-0 flex-col gap-2 border-b border-line-primary bg-bg-secondary px-4 py-3",
      "data-card-header": "",
    },
    h(
      "h1",
      {
        id: props.titleID,
        class: "min-w-0 line-clamp-2 text-md font-semibold wrap-anywhere",
        tabIndex: -1,
        "data-focus-fallback": "",
      },
      props.title,
    ),
    h(
      "dl",
      {
        class: "flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-fg-secondary",
        "aria-label": "Subagent status",
        "data-dashboard": "",
      },
      inlineMetric(
        "Status",
        h(
          "span",
          { class: "inline-flex items-center gap-1.5 font-medium text-fg-primary" },
          statusGlyph("pending"),
          props.statusLabel,
        ),
      ),
    ),
  );
}

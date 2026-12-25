// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, h } from "preact";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { ToolCallView, TurnPart, TurnUserPart } from "../shared/schema.js";
import {
  BUTTON,
  codeBlock,
  GHOST_BUTTON,
  MUTED,
  NOTE,
  pathLabel,
  type RenderCallbacks,
  SUMMARY,
  separator,
  statusGlyph,
  TRIANGLE_SUMMARY,
} from "./elements.js";
import { formatDuration, isCurrentCopy, TOOL_STATUS_LABELS, workspaceRelative } from "./helpers.js";
import { type HeadingLevel, renderMarkdown } from "./markdown.js";

/** One tool call's on-demand load of its full input and output. */
export type ToolLoad =
  /** `retrying` follows a load that failed. */
  | { readonly state: "loading"; readonly retrying?: boolean | undefined }
  | {
      readonly state: "loaded";
      readonly tool: ToolCallView;
      readonly messageID: string | null;
      /** Who read the copy: only the view's own read is known to use the full size budget. */
      readonly source: "host" | "ui";
      /** Read after the turn had ended, so reading it again would say nothing newer. */
      readonly final?: boolean | undefined;
      /** A background refresh is in flight for this previously loaded copy. */
      readonly refreshing?: boolean | undefined;
      /** Last refresh failure; the previous copy stays on screen with a Retry button. */
      readonly refreshError?: string | undefined;
    }
  | { readonly state: "error"; readonly message: string };

/** Within this distance of the end, the reader still counts as following the output. */
const FOLLOW_SLACK_PX = 48;
/** A longer prompt shows this much of itself until asked for the rest. */
const PROMPT_PREVIEW_LINES = 4;
const PROMPT_PREVIEW_CHARS = 280;
/** A finished inline result clamps past this height until the reader asks for all of it. */
const RESULT_PREVIEW_LINES = 8;
const RESULT_PREVIEW_CHARS = 520;
/** Runs of these, once done, say little one by one. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "glob",
  "grep",
  "list",
  "search",
  "webfetch",
  "websearch",
  "view",
]);
const MIN_COLLAPSED_TOOLS = 3;

/** A prompt as the reader sent it: plain text, never rendered as Markdown. */
export function UserPrompt({
  part,
  withdrawing = false,
  onWithdraw,
}: {
  readonly part: TurnUserPart;
  readonly withdrawing?: boolean;
  readonly onWithdraw?: RenderCallbacks["onWithdrawQueued"];
}): ComponentChild {
  const { id, text, queued, clipped } = part;
  const [expanded, setExpanded] = useState(false);
  const lines = text.split("\n");
  const long = lines.length > PROMPT_PREVIEW_LINES || text.length > PROMPT_PREVIEW_CHARS;
  const preview = lines.slice(0, PROMPT_PREVIEW_LINES).join("\n").slice(0, PROMPT_PREVIEW_CHARS);
  const textID = `prompt-${id}`;
  return h(
    "div",
    {
      class:
        "flex min-w-0 flex-col items-start gap-2 rounded-r-md border-l-[3px] border-line-control bg-bg-secondary px-4 py-3",
      "data-prompt": "",
    },
    h("p", { class: `${NOTE} font-medium` }, queued ? "Queued follow-up" : "Prompt"),
    h(
      "p",
      { id: textID, class: "wrap-anywhere whitespace-pre-wrap" },
      long && !expanded ? `${preview.trimEnd().toWellFormed()}…` : text,
    ),
    long
      ? h(
          "button",
          {
            type: "button",
            class: `${GHOST_BUTTON} -ml-2.5 text-fg-primary hover:bg-bg-primary`,
            "aria-expanded": expanded ? "true" : "false",
            "aria-controls": textID,
            "data-focus": textID,
            onClick: () => setExpanded(!expanded),
          },
          expanded ? "Show less" : "Show full prompt",
        )
      : null,
    clipped
      ? h("p", { class: NOTE }, "Prompt clipped; open the session in OpenCode for all of it.")
      : null,
    queued && onWithdraw
      ? h(
          "button",
          {
            type: "button",
            class: `${GHOST_BUTTON} -ml-2.5 text-fg-primary hover:bg-bg-primary`,
            // Not `disabled`, which would drop keyboard focus while withdrawing.
            "aria-disabled": withdrawing ? "true" : "false",
            "data-focus": `withdraw:${id}`,
            onClick: () => withdrawing || onWithdraw(id),
          },
          "Withdraw",
        )
      : null,
  );
}

/** Model prose: rendered Markdown, or its source. */
function TextBlock(props: {
  readonly text: string;
  readonly clipped?: boolean | undefined;
  readonly raw: boolean;
  readonly headingBaseLevel: HeadingLevel;
  readonly callbacks: RenderCallbacks;
}): ComponentChild {
  const { text, raw, headingBaseLevel, callbacks } = props;
  const rendered = useMemo(
    () => renderMarkdown(text, callbacks.onOpenExternalLink, headingBaseLevel),
    [text, callbacks.onOpenExternalLink, headingBaseLevel],
  );
  return h(
    "div",
    { class: "flex min-w-0 flex-col gap-1" },
    raw
      ? codeBlock(text, { key: "raw" })
      : h("div", { key: "markdown", class: "flex min-w-0 flex-col gap-2 wrap-anywhere" }, rendered),
    props.clipped
      ? h("p", { class: NOTE }, "Text clipped; open the session in OpenCode for all of it.")
      : null,
  );
}

/** Slices long Markdown prose to a compact preview without leaving an unclosed code fence. */
function previewResultText(text: string): string {
  const cut = text
    .split("\n")
    .slice(0, RESULT_PREVIEW_LINES)
    .join("\n")
    .slice(0, RESULT_PREVIEW_CHARS)
    .trimEnd()
    .toWellFormed();
  const fences = cut.match(/^[ \t]{0,3}(`{3,}|~{3,})/gm);
  const openFence = fences && fences.length % 2 === 1 ? fences.at(-1)?.trim() : undefined;
  return openFence ? `${cut}\n${openFence}\n…` : `${cut}…`;
}

/** Clamped final assistant result for a settled inline card. */
export function ResultPreview(props: {
  readonly id: string;
  readonly text: string;
  readonly clipped?: boolean | undefined;
  readonly raw: boolean;
  readonly headingBaseLevel: HeadingLevel;
  readonly callbacks: RenderCallbacks;
}): ComponentChild {
  const { id, text, clipped, raw, headingBaseLevel, callbacks } = props;
  const [expanded, setExpanded] = useState(false);
  const long = text.split("\n").length > RESULT_PREVIEW_LINES || text.length > RESULT_PREVIEW_CHARS;
  const shown = long && !expanded ? previewResultText(text) : text;
  const bodyID = `result-${id}`;
  return h(
    "div",
    { class: "flex min-w-0 flex-col items-start gap-2" },
    h(
      "div",
      { id: bodyID, class: "min-w-0 w-full" },
      h(TextBlock, { text: shown, clipped, raw, headingBaseLevel, callbacks }),
    ),
    long
      ? h(
          "button",
          {
            type: "button",
            class: `${GHOST_BUTTON} -ml-2.5 text-fg-primary`,
            "aria-expanded": expanded ? "true" : "false",
            "aria-controls": bodyID,
            "data-focus": bodyID,
            onClick: () => setExpanded(!expanded),
          },
          expanded ? "Show less" : "Show full result",
        )
      : null,
  );
}

/** Step and failure summary for an inline Activity disclosure row (no middots or em-dashes). */
export function activitySummary(parts: readonly TurnPart[]): string {
  let steps = 0;
  let failed = 0;
  for (const part of parts) {
    if (part.type !== "tool") continue;
    steps += 1;
    if (part.tool.status === "error") failed += 1;
  }
  if (steps === 0) return "";
  const count = `${steps} step${steps === 1 ? "" : "s"}`;
  return failed > 0 ? `${count}, ${failed} failed` : count;
}

/** What a loaded copy of a tool call still lacks: the server may clip it, OpenCode may truncate. */
export function loadedStatus({ clipped, upstreamTruncated }: ToolCallView): string {
  if (clipped && upstreamTruncated) {
    return "Truncated by OpenCode and clipped to response size limit; open the session in OpenCode.";
  }
  if (clipped) {
    return "Output clipped to response size limit; open the session in OpenCode for all of it.";
  }
  return upstreamTruncated
    ? "Truncated by OpenCode (exceeded tool output limit)."
    : "Full output loaded.";
}

/** The path a call worked on, or else its command or pattern. */
function toolTarget(tool: ToolCallView, workspaceUri: string | undefined): ComponentChild {
  const { summary, name } = tool;
  if (summary === name) return null;
  const isPath = summary.includes("/") && !/\s|:\/\//.test(summary);
  return isPath
    ? pathLabel(workspaceRelative(summary, workspaceUri))
    : h("span", { class: `min-w-0 truncate font-mono text-xs ${MUTED}` }, summary);
}

function duration(startedAt: number | undefined, completedAt: number | undefined): ComponentChild {
  if (startedAt === undefined || completedAt === undefined) return null;
  return h(
    "span",
    { class: `ml-auto shrink-0 pl-2 text-xs tabular-nums ${MUTED}` },
    formatDuration(completedAt - startedAt),
  );
}

function toolRow(
  part: ToolCallView,
  workspaceUri: string | undefined,
  load: ToolLoad | undefined,
  callbacks: RenderCallbacks,
  disclosure: { readonly open?: boolean; readonly onToggle?: (event: Event) => void } = {},
): ComponentChild {
  const copy = load?.state === "loaded" ? load : undefined;
  // A clipped copy must not replace a preview that is whole.
  const full =
    copy && (!copy.tool.clipped || part.clipped) && isCurrentCopy(copy.tool, part)
      ? copy.tool
      : undefined;
  const tool = full ?? part;
  // The host may have asked for its copy with a small `maxBytes`, so clipped is not the last word.
  const offerLoad = tool.clipped === true && (!full || copy?.source !== "ui");
  const loading = load?.state === "loading" || copy?.refreshing === true;
  const failure = load?.state === "error" ? load.message : copy?.refreshError;
  // Shared by every control that replaces another here, so that the focus follows.
  const focusKey = `load:${part.id}`;
  const retry = (label: string) =>
    h(
      "button",
      {
        type: "button",
        class: BUTTON,
        // Not `disabled`, which would drop keyboard focus while loading.
        "aria-disabled": loading ? "true" : "false",
        "data-focus": focusKey,
        onClick: () => loading || callbacks.onLoadTool?.(part.id),
      },
      label,
    );
  const sections = [
    ["input", tool.input],
    ["output", tool.output],
    ["error", tool.error],
  ] as const;
  const running = tool.status !== "completed" && tool.status !== "error";
  const target = toolTarget(tool, workspaceUri);
  const elapsed = duration(tool.startedAt, tool.completedAt);

  return h(
    "details",
    { class: "group/tool min-w-0", ...disclosure },
    h(
      "summary",
      {
        class: `${SUMMARY} rounded-sm px-2 py-1.5 hover:bg-bg-secondary`,
        "data-focus": `tool:${part.id}`,
      },
      statusGlyph(tool.status, running ? "◌" : undefined),
      h("span", { class: "sr-only" }, `${TOOL_STATUS_LABELS[tool.status]}: `),
      h("span", { class: "shrink-0 text-sm font-medium" }, tool.name),
      target ? [separator(), target] : null,
      elapsed ? [separator(), elapsed] : null,
      h(
        "span",
        {
          class: `shrink-0 group-open/tool:rotate-90 ${MUTED} ${tool.completedAt === undefined ? "ml-auto" : ""}`,
          "aria-hidden": "true",
        },
        "›",
      ),
    ),
    h(
      "div",
      { class: "flex min-w-0 flex-col gap-1 py-1 pl-5" },
      sections.map(([name, value]) =>
        value
          ? h(
              "div",
              { key: name, "data-section": name },
              h("div", { class: NOTE }, name),
              codeBlock(value, name === "error" ? { tone: "text-fg-danger" } : {}),
            )
          : null,
      ),
      sections.every(([, value]) => !value)
        ? h("p", { class: NOTE }, "No input or output recorded.")
        : null,
      offerLoad
        ? h(
            "div",
            { key: "load", class: "flex flex-wrap items-center gap-2" },
            retry(loading ? "Loading…" : "Load full output"),
            failure === undefined ? null : h("span", { class: "text-fg-danger" }, failure),
          )
        : null,
      full && !offerLoad && copy?.refreshError !== undefined
        ? h(
            "div",
            { key: "stale", class: "flex flex-wrap items-center gap-2" },
            h("p", { class: NOTE }, "This output may be out of date."),
            h("span", { class: "text-fg-danger" }, copy.refreshError),
            retry("Retry"),
          )
        : null,
      // Takes over the focus of the button it replaces.
      full && !offerLoad && copy?.refreshError === undefined
        ? h(
            "p",
            { key: "loaded", class: NOTE, tabIndex: -1, "data-focus": focusKey },
            copy?.refreshing ? "Refreshing final output…" : loadedStatus(full),
          )
        : null,
      // The note on a loaded copy says this too.
      (!full || offerLoad) && tool.upstreamTruncated
        ? h("p", { class: NOTE }, "Truncated by OpenCode (exceeded tool output limit).")
        : null,
    ),
  );
}

/** The tool rows and groups the reader has open, which outlive a row moving into a group. */
interface Disclosures {
  readonly opened: ReadonlySet<string>;
  readonly onToggle: (key: string, event: Event) => void;
}

/** From the first start to the last end, if every call reports both. */
function groupDuration(tools: readonly ToolCallView[]): ComponentChild {
  const starts = tools.flatMap(({ startedAt }) => (startedAt === undefined ? [] : [startedAt]));
  const ends = tools.flatMap(({ completedAt }) => (completedAt === undefined ? [] : [completedAt]));
  if (starts.length !== tools.length || ends.length !== tools.length) return null;
  return duration(Math.min(...starts), Math.max(...ends));
}

/** One row for a run of finished read-only calls, which opens into them. */
function toolGroup(
  tools: readonly ToolCallView[],
  rows: ComponentChild,
  { opened, onToggle }: Disclosures,
): ComponentChild {
  const key = `group:${tools[0]?.id}`;
  // A row the reader opened must stay in sight when it joins a group.
  const open = opened.has(key) || tools.some(({ id }) => opened.has(`tool:${id}`));
  const counts = new Map<string, number>();
  for (const { name } of tools) counts.set(name, (counts.get(name) ?? 0) + 1);
  const breakdown = [...counts].map(([name, count]) => `${count} ${name}`).join(", ");
  const elapsed = groupDuration(tools);
  return h(
    "details",
    {
      key,
      class: "group min-w-0",
      "data-tool-group": "",
      open,
      onToggle: (event: Event) => onToggle(key, event),
    },
    h(
      "summary",
      { class: `${TRIANGLE_SUMMARY} rounded-sm px-2 py-1.5 hover:bg-bg-secondary` },
      statusGlyph("completed"),
      h("span", { class: "shrink-0 text-sm font-medium" }, `${tools.length} steps`),
      separator(),
      h("span", { class: `min-w-0 truncate text-xs ${MUTED}` }, breakdown),
      elapsed ? [separator(), elapsed] : null,
    ),
    h("div", { class: "flex min-w-0 flex-col gap-0.5 pl-4" }, rows),
  );
}

/** The tool calls that the turn's bounded `parts` still show. */
export function listedToolIDs(parts: readonly TurnPart[]): ReadonlySet<string> {
  return new Set(parts.flatMap((part) => (part.type === "tool" ? [part.tool.id] : [])));
}

/** Loaded tool calls that the turn's bounded `parts` left out, open so that they are seen. */
export function unlistedTools(
  parts: readonly TurnPart[],
  workspaceUri: string | undefined,
  toolLoads: ReadonlyMap<string, ToolLoad> | undefined,
  callbacks: RenderCallbacks,
): ComponentChild {
  const listed = listedToolIDs(parts);
  const unlisted = [...(toolLoads?.values() ?? [])].flatMap((load) =>
    load.state === "loaded" && !listed.has(load.tool.id) ? [load] : [],
  );
  if (unlisted.length === 0) return null;
  return h(
    "section",
    { key: "unlisted", class: "flex min-w-0 flex-col", "aria-label": "Loaded tool output" },
    unlisted.map((load) =>
      h(
        "div",
        { key: load.tool.id },
        toolRow(load.tool, workspaceUri, load, callbacks, { open: true }),
      ),
    ),
  );
}

export interface TranscriptProps {
  readonly parts: readonly TurnPart[];
  readonly workspaceUri: string | undefined;
  /** The level of the shallowest heading in the model's prose. */
  readonly headingBaseLevel: HeadingLevel;
  readonly toolLoads: ReadonlyMap<string, ToolLoad> | undefined;
  readonly raw: boolean;
  /** Queued follow-ups whose withdrawal is under way, by message ID. */
  readonly withdrawing: ReadonlySet<string> | undefined;
  readonly callbacks: RenderCallbacks;
  /** Auto-follow new output and offer Jump to latest (side pane only; false in inline cards). */
  readonly follow?: boolean;
  /** Keep only the trailing N rendered rows (live preview in inline cards). */
  readonly tailLimit?: number;
}

export function isQueuedPrompt(part: TurnPart): boolean {
  return part.type === "user" && part.queued === true;
}

function isCollapsible(tool: ToolCallView): boolean {
  return tool.status === "completed" && READ_ONLY_TOOLS.has(tool.name);
}

/** The rows of a turn, with runs of finished read-only calls folded. */
function streamRows(
  {
    parts,
    workspaceUri,
    headingBaseLevel,
    toolLoads,
    raw,
    withdrawing,
    callbacks,
  }: TranscriptProps,
  disclosures: Disclosures,
): readonly ComponentChild[] {
  const rows: ComponentChild[] = [];
  let run: ToolCallView[] = [];
  const row = (tool: ToolCallView) =>
    h(
      "div",
      { key: `tool:${tool.id}` },
      toolRow(tool, workspaceUri, toolLoads?.get(tool.id), callbacks, {
        open: disclosures.opened.has(`tool:${tool.id}`),
        onToggle: (event) => disclosures.onToggle(`tool:${tool.id}`, event),
      }),
    );
  const flush = () => {
    if (run.length >= MIN_COLLAPSED_TOOLS) rows.push(toolGroup(run, run.map(row), disclosures));
    else rows.push(...run.map(row));
    run = [];
  };
  // A queued follow-up has not reached the model yet, so it waits below the running work.
  const ordered = [
    ...parts.filter((part) => !isQueuedPrompt(part)),
    ...parts.filter(isQueuedPrompt),
  ];
  for (const part of ordered) {
    if (part.type === "tool" && isCollapsible(part.tool)) {
      run.push(part.tool);
      continue;
    }
    flush();
    if (part.type === "tool") rows.push(row(part.tool));
    else if (part.type === "user") {
      rows.push(
        h(UserPrompt, {
          key: `user:${part.id}`,
          part,
          withdrawing: withdrawing?.has(part.id) ?? false,
          onWithdraw: callbacks.onWithdrawQueued,
        }),
      );
    } else if (part.type === "text") {
      rows.push(
        h(TextBlock, {
          key: `text:${part.id}`,
          text: part.text,
          clipped: part.clipped,
          raw,
          headingBaseLevel,
          callbacks,
        }),
      );
    } else if (part.level === "info") {
      rows.push(h("p", { key: `notice:${part.id}`, class: `${NOTE} wrap-anywhere` }, part.text));
    } else {
      rows.push(
        h(
          "p",
          {
            key: `notice:${part.id}`,
            class:
              "rounded-r-md border-l-[3px] border-fg-danger bg-alert-danger-bg px-4 py-3 text-sm wrap-anywhere",
            "data-alert": "",
          },
          h("span", { class: "sr-only" }, "Error: "),
          part.text,
        ),
      );
    }
  }
  flush();
  return rows;
}

/** Where the transcript ends inside `box` (stopping before any changed-files tray below it). */
function transcriptEnd(box: Element, list: HTMLElement | null): number {
  if (list) {
    const rect = list.getBoundingClientRect();
    if (rect.height > 0) {
      if (box === document.documentElement) return rect.bottom + window.scrollY;
      return rect.bottom - box.getBoundingClientRect().top + box.scrollTop;
    }
  }
  return box.scrollHeight;
}

/** Whether `box` shows the end of the transcript. */
function atEnd(box: Element, list: HTMLElement | null): boolean {
  return transcriptEnd(box, list) - box.scrollTop - box.clientHeight <= FOLLOW_SLACK_PX;
}

/**
 * The turn oldest first, following new output while the reader is at its end (when `follow` is
 * enabled in the side pane). It does not scroll itself: the pane does where it is split, else the
 * document.
 */
export function Transcript(props: TranscriptProps): ComponentChild {
  const follow = props.follow ?? true;
  const list = useRef<HTMLDivElement>(null);
  const jumpButton = useRef<HTMLButtonElement>(null);
  const mounted = useRef(false);
  const [behind, setBehind] = useState(false);
  const [opened, setOpened] = useState<ReadonlySet<string>>(new Set<string>());

  function onToggle(key: string, event: Event): void {
    const { open } = event.currentTarget as HTMLDetailsElement;
    setOpened((previous) => {
      if (previous.has(key) === open) return previous;
      const next = new Set(previous);
      if (open) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  const column = () => list.current?.closest<HTMLElement>("[data-scroller]") ?? null;

  function scroller(): Element {
    const box = column();
    return box && box.scrollHeight > box.clientHeight ? box : document.documentElement;
  }

  function toEnd(): void {
    const box = scroller();
    const target = Math.max(0, transcriptEnd(box, list.current) - box.clientHeight);
    box.scrollTop = target;
  }

  // Measured before this render reaches the DOM, so it also counts what grew without a scroll,
  // such as a tool call the reader opened.
  const following = follow && list.current !== null && atEnd(scroller(), list.current);

  /** Scrolling could carry a focused control out of sight (WCAG 2.2, Focus Not Obscured). */
  function holdsFocus(): boolean {
    const area = column() ?? list.current;
    const active = document.activeElement;
    return area !== null && active !== area && area.contains(active);
  }

  function syncBehind(): void {
    const next = !atEnd(scroller(), list.current);
    if (!next && jumpButton.current && document.activeElement === jumpButton.current) {
      list.current?.focus({ preventScroll: true });
    }
    setBehind(next);
  }

  useLayoutEffect(() => {
    if (!follow) return;
    // A newly shown turn starts at its top, where the title and the status are.
    if (!mounted.current) {
      mounted.current = true;
      return;
    }
    if (following && !holdsFocus()) toEnd();
    else syncBehind();
  }, [follow, props.parts]);

  useEffect(() => {
    if (!follow) return;
    const box = column();
    box?.addEventListener("scroll", syncBehind, { passive: true });
    window.addEventListener("scroll", syncBehind, { passive: true });
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(syncBehind);
      if (box) observer.observe(box);
      if (list.current) observer.observe(list.current);
    }
    return () => {
      box?.removeEventListener("scroll", syncBehind);
      window.removeEventListener("scroll", syncBehind);
      observer?.disconnect();
    };
  }, [follow]);

  function jump(): void {
    setBehind(false);
    toEnd();
    // The button goes away, so the focus moves to what it revealed.
    list.current?.focus({ preventScroll: true });
  }

  const allRows = streamRows(props, { opened, onToggle });
  const rows = props.tailLimit === undefined ? allRows : allRows.slice(-props.tailLimit);
  const label = props.tailLimit === undefined ? "Transcript" : "Latest activity";

  return h(
    "div",
    { class: "flex min-w-0 flex-col gap-1" },
    h(
      "div",
      {
        ref: list,
        class:
          props.tailLimit === undefined
            ? "flex min-w-0 flex-col gap-3"
            : "flex min-h-24 min-w-0 flex-col gap-2",
        role: "group",
        "aria-label": label,
        tabIndex: -1,
      },
      rows,
    ),
    follow && behind
      ? h(
          "button",
          {
            ref: jumpButton,
            type: "button",
            class: `${BUTTON} sticky bottom-2 self-center bg-bg-primary`,
            onClick: jump,
          },
          "Jump to latest",
        )
      : null,
  );
}

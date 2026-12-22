// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, h } from "preact";
import { useLayoutEffect, useMemo, useRef, useState } from "preact/hooks";
import type { FileDiffView, ToolCallView, TurnPart } from "../shared/schema.js";
import {
  BUTTON,
  codeBlock,
  MUTED,
  NOTE,
  type RenderCallbacks,
  SUMMARY,
  statusPill,
} from "./elements.js";
import { isCurrentCopy, TOOL_STATUS_LABELS, validateFileUri } from "./helpers.js";
import { type HeadingLevel, renderMarkdown } from "./markdown.js";

/** One tool call's on-demand load of its full input, output and patches. */
export type ToolLoad =
  /** `retrying` follows a load that failed. */
  | { readonly state: "loading"; readonly retrying?: boolean | undefined }
  | {
      readonly state: "loaded";
      readonly tool: ToolCallView;
      readonly messageID: string | null;
      /** Who read the copy: only the view's own read is known to use the full size budget. */
      readonly source: "host" | "ui";
      /** The workspace the copy was read for, the only one its file links hold in. */
      readonly workspaceUri?: string | undefined;
      /** Read after the turn had ended, so reading it again would say nothing newer. */
      readonly final?: boolean | undefined;
      /** A background refresh is in flight for this previously loaded copy. */
      readonly refreshing?: boolean | undefined;
      /** Last refresh failure; the previous copy stays on screen with a Retry button. */
      readonly refreshError?: string | undefined;
    }
  | { readonly state: "error"; readonly message: string };

const COPY_FEEDBACK_MS = 4_000;
/** Within this distance of the end, the reader still counts as following the output. */
const FOLLOW_SLACK_PX = 48;

const CHIP =
  "inline-flex min-h-6 max-w-full items-center gap-2 rounded-md border border-line-primary px-2";

/** A changed file, which opens only through a URI the server vouched for. */
export function fileChip(
  diff: FileDiffView,
  workspaceUri: string | undefined,
  callbacks: RenderCallbacks,
): ComponentChild {
  const uri = validateFileUri(diff.fileUri, workspaceUri);
  const content = [
    h("span", { class: "truncate font-mono text-xs" }, diff.file),
    h("span", { class: "text-fg-success tabular-nums" }, `+${diff.additions}`),
    h("span", { class: "text-fg-danger tabular-nums" }, `-${diff.deletions}`),
  ];
  if (uri === null) {
    return h(
      "span",
      { class: `${CHIP} border-dashed text-fg-tertiary`, title: "Cannot be opened from here" },
      content,
      h("span", { class: "sr-only" }, " (cannot be opened from here)"),
    );
  }
  return h(
    "button",
    {
      type: "button",
      class: `${CHIP} bg-bg-secondary hover:bg-bg-tertiary`,
      title: `Open ${diff.file}`,
      onClick: () => callbacks.onOpenFile?.(uri),
    },
    content,
  );
}

export function patchText(diff: FileDiffView): ComponentChild {
  return h(
    "div",
    { class: "w-full min-w-0" },
    codeBlock("Diff patch", diff.patch),
    diff.clipped ? h("p", { class: NOTE }, "Patch clipped.") : null,
  );
}

function selectContents(node: Node): void {
  const range = document.createRange();
  range.selectNodeContents(node);
  const selection = getSelection();
  selection?.removeAllRanges();
  selection?.addRange(range);
}

/** Model prose: rendered Markdown, its source on request, and a way to copy that source. */
function TextBlock(props: {
  readonly text: string;
  readonly clipped?: boolean | undefined;
  readonly headingBaseLevel: HeadingLevel;
  readonly callbacks: RenderCallbacks;
}): ComponentChild {
  const { text, headingBaseLevel, callbacks } = props;
  const [raw, setRaw] = useState(false);
  const [copied, setCopied] = useState<{ readonly by: "clipboard" | "reader" } | null>(null);
  const source = useRef<HTMLPreElement>(null);
  const mounted = useRef(true);
  const rendered = useMemo(
    () => renderMarkdown(text, callbacks.onOpenExternalLink, headingBaseLevel),
    [text, callbacks.onOpenExternalLink, headingBaseLevel],
  );
  const shortcut = /Mac|iPhone|iPad/.test(navigator.userAgent) ? "⌘C" : "Ctrl+C";

  useLayoutEffect(() => {
    if (!copied) return;
    // The source is on screen only now, after the switch to Raw.
    if (copied.by === "reader" && source.current) selectContents(source.current);
    const timer = setTimeout(() => setCopied(null), COPY_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);

  // A layout effect: a passive one may not have run, and so have no cleanup, at an early unmount.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      // The reader may have left this text, and must not hear about it elsewhere.
      if (!mounted.current) return;
      setCopied({ by: "clipboard" });
      callbacks.onAnnounce?.("Copied raw markdown");
    } catch {
      if (!mounted.current) return;
      // Hosts may deny the clipboard to a sandboxed frame.
      setRaw(true);
      setCopied({ by: "reader" });
      callbacks.onAnnounce?.(`Press ${shortcut} to copy the selected markdown`);
    }
  }

  let copyLabel = "Copy raw";
  if (copied) copyLabel = copied.by === "clipboard" ? "Copied" : `Press ${shortcut}`;

  return h(
    "div",
    { class: "flex min-w-0 flex-col gap-1" },
    h(
      "div",
      { class: "flex justify-end gap-1" },
      h(
        "button",
        {
          type: "button",
          class: BUTTON,
          "aria-pressed": raw ? "true" : "false",
          onClick: () => setRaw(!raw),
        },
        // Hidden from the name: `aria-pressed` already says it, and the name must not change.
        raw ? h("span", { class: "mr-1", "aria-hidden": "true" }, "✓") : null,
        "Raw",
      ),
      h("button", { type: "button", class: BUTTON, onClick: () => void copy() }, copyLabel),
    ),
    raw
      ? codeBlock("Raw markdown", text, { key: "raw", ref: source })
      : h("div", { key: "markdown", class: "flex min-w-0 flex-col gap-2 wrap-anywhere" }, rendered),
    props.clipped
      ? h("p", { class: NOTE }, "Text clipped; open the session in OpenCode for all of it.")
      : null,
  );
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

function toolRow(
  part: ToolCallView,
  workspaceUri: string | undefined,
  load: ToolLoad | undefined,
  callbacks: RenderCallbacks,
  open?: boolean,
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
    ["input", "Tool input", tool.input],
    ["output", "Tool output", tool.output],
    ["error", "Tool error", tool.error],
  ] as const;
  const empty = sections.every(([, , value]) => !value) && !tool.patches?.length;

  return h(
    "details",
    { class: "group min-w-0 rounded-md border border-line-secondary px-2 py-1", open },
    h(
      "summary",
      { class: SUMMARY },
      statusPill(tool.status, TOOL_STATUS_LABELS[tool.status]),
      h("span", { class: "min-w-0 font-medium break-all" }, tool.name),
      h("span", { class: `min-w-0 truncate ${MUTED}` }, tool.summary),
    ),
    sections.map(([name, label, value]) =>
      value
        ? h(
            "div",
            { key: name, class: "mt-1" },
            h("div", { class: "text-xs text-fg-tertiary" }, name),
            codeBlock(label, value, name === "error" ? { tone: "text-fg-danger" } : {}),
          )
        : null,
    ),
    tool.patches?.map((diff) =>
      h(
        "div",
        { key: `patch:${diff.file}`, class: "mt-1 flex min-w-0 flex-col items-start gap-1" },
        fileChip(diff, workspaceUri, callbacks),
        diff.patch ? patchText(diff) : null,
      ),
    ),
    empty ? h("p", { class: MUTED }, "No details recorded.") : null,
    offerLoad
      ? h(
          "div",
          { key: "load", class: "mt-1 flex flex-wrap items-center gap-2" },
          retry(loading ? "Loading…" : "Load full output"),
          failure === undefined ? null : h("span", { class: "text-fg-danger" }, failure),
        )
      : null,
    full && !offerLoad && copy?.refreshError !== undefined
      ? h(
          "div",
          { key: "stale", class: "mt-1 flex flex-wrap items-center gap-2" },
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
    { class: "flex min-w-0 flex-col gap-2 p-1.5", "aria-label": "Loaded tool output" },
    unlisted.map((load) =>
      h("div", { key: load.tool.id }, toolRow(load.tool, workspaceUri, load, callbacks, true)),
    ),
  );
}

export interface TranscriptProps {
  readonly parts: readonly TurnPart[];
  readonly workspaceUri: string | undefined;
  /** The level of the shallowest heading in the model's prose. */
  readonly headingBaseLevel: HeadingLevel;
  readonly toolLoads: ReadonlyMap<string, ToolLoad> | undefined;
  readonly callbacks: RenderCallbacks;
}

/** The turn oldest first, following new output until the reader scrolls away. */
export function Transcript({
  parts,
  workspaceUri,
  headingBaseLevel,
  toolLoads,
  callbacks,
}: TranscriptProps): ComponentChild {
  const scroller = useRef<HTMLDivElement>(null);
  const [behind, setBehind] = useState(false);

  function atEnd(): boolean {
    const box = scroller.current;
    return !box || box.scrollHeight - box.scrollTop - box.clientHeight <= FOLLOW_SLACK_PX;
  }

  function toEnd(): void {
    const box = scroller.current;
    if (box) box.scrollTop = box.scrollHeight;
  }

  // Measured before this render reaches the DOM, so it also counts what grew without a scroll,
  // such as a tool call the reader opened.
  const following = atEnd();

  /** Scrolling could carry a focused control out of sight (WCAG 2.2, Focus Not Obscured). */
  function holdsFocus(): boolean {
    const box = scroller.current;
    const active = document.activeElement;
    return box !== null && active !== box && box.contains(active);
  }

  useLayoutEffect(() => {
    if (following && !holdsFocus()) toEnd();
    else setBehind(!atEnd());
  }, [parts]);

  function jump(): void {
    setBehind(false);
    toEnd();
    // The button goes away, so the focus moves to what it revealed.
    scroller.current?.focus({ preventScroll: true });
  }

  return h(
    "div",
    { class: "flex min-w-0 flex-col items-center gap-1" },
    h(
      "div",
      {
        ref: scroller,
        // The padding keeps focus outlines inside the box that clips them.
        class: "flex max-h-96 w-full min-w-0 flex-col gap-2 overflow-auto p-1.5",
        role: "region",
        "aria-label": "Transcript",
        tabIndex: 0,
        onScroll: () => setBehind(!atEnd()),
      },
      parts.map((part) =>
        part.type === "text"
          ? h(TextBlock, {
              key: `text:${part.id}`,
              text: part.text,
              clipped: part.clipped,
              headingBaseLevel,
              callbacks,
            })
          : h(
              "div",
              { key: `tool:${part.tool.id}` },
              toolRow(part.tool, workspaceUri, toolLoads?.get(part.tool.id), callbacks),
            ),
      ),
    ),
    behind ? h("button", { type: "button", class: BUTTON, onClick: jump }, "Jump to latest") : null,
  );
}

// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, type ComponentChildren, h, type Ref } from "preact";
import type { RunState, ToolCallStatus } from "../shared/schema.js";

/** The prompt a Stop button was drawn for, so that a press never reaches another one. */
export interface StopTarget {
  readonly sessionID: string;
  readonly messageID: string;
  readonly incarnation: string;
  /** Lets the server check the same, when it named one. */
  readonly token: string | undefined;
}

/** What the reader can ask for. The controller implements it; views only call it. */
export interface RenderCallbacks {
  readonly onStop?: (target: StopTarget) => void;
  readonly onOpenFile?: (fileUri: string) => void;
  readonly onOpenExternalLink?: (url: string) => void;
  readonly onSelectSession?: (sessionID: string) => void;
  /** Back from the detail to the session list, on a narrow pane. */
  readonly onShowList?: () => void;
  /** Null returns to the session's latest turn. */
  readonly onSelectTurn?: (messageID: string | null) => void;
  readonly onToggleTurns?: (open: boolean) => void;
  readonly onLoadTool?: (toolID: string) => void;
  readonly onTogglePause?: () => void;
  readonly onToggleRaw?: () => void;
  /** Removes a follow-up that is still queued, by its message ID. */
  readonly onWithdrawQueued?: (messageID: string) => void;
  readonly onReconnect?: () => void;
  readonly onLoadWithoutDiffs?: () => void;
  readonly onToggleCompleted?: (open: boolean) => void;
  readonly onAnnounce?: (message: string) => void;
  readonly onShowSubagents?: () => void;
  readonly onRetryDiff?: (() => void) | undefined;
}

const BUTTON_BASE =
  "inline-flex min-h-7 min-w-7 shrink-0 items-center justify-center gap-1.5 rounded-sm px-2.5 text-xs font-medium aria-disabled:opacity-60";
/** Default borderless control for secondary, inline, icon, and row actions (DESIGN.md §3). */
export const GHOST_BUTTON = `${BUTTON_BASE} text-fg-secondary hover:bg-bg-secondary hover:text-fg-primary aria-pressed:bg-bg-secondary aria-pressed:font-semibold aria-pressed:text-fg-primary`;
/** Framed recovery action when user intervention is needed (DESIGN.md §3). */
export const BUTTON = `${BUTTON_BASE} border border-line-control hover:bg-bg-secondary aria-pressed:bg-bg-secondary aria-pressed:font-semibold`;
/** Framed destructive Stop action (DESIGN.md §3). */
export const DANGER_BUTTON = `${BUTTON_BASE} border border-fg-danger bg-alert-danger-bg text-fg-danger`;
/** A disclosure row without the browser's marker. */
export const SUMMARY =
  "flex min-h-8 min-w-0 list-none items-center gap-2 [&::-webkit-details-marker]:hidden";
/** A disclosure row with a leading triangle. The parent `details` needs the `group` class. */
export const TRIANGLE_SUMMARY = `${SUMMARY} before:text-fg-secondary before:content-['▸'] group-open:before:content-['▾']`;
export const MUTED = "text-fg-secondary";
export const NOTE = "text-xs text-fg-secondary";
/** A raised block of code or output, which wraps and grows with its content. */
const PRE =
  "rounded-sm bg-bg-secondary px-3 py-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap";

/** Keeps adjacent fields of one control apart in its accessible name. */
export function separator(): ComponentChild {
  return h("span", { class: "sr-only" }, ", ");
}

type Status = RunState | ToolCallStatus;

// Tailwind only generates classes it finds spelled out in full. The shapes differ, so colour is
// never the only cue.
const GLYPHS: Record<Status, readonly [glyph: string, tone: string]> = {
  pending: ["◌", "text-fg-secondary"],
  streaming: ["◌", "text-fg-info"],
  running: ["●", "text-fg-info"],
  retrying: ["▲", "text-fg-warning"],
  needs_input: ["◆", "text-fg-warning"],
  succeeded: ["✓", "text-fg-success"],
  completed: ["✓", "text-fg-success"],
  failed: ["✕", "text-fg-danger"],
  error: ["✕", "text-fg-danger"],
  interrupted: ["■", "text-fg-secondary"],
};

/** Decoration beside the state's name, which carries the meaning. */
export function statusGlyph(status: Status, override?: string): ComponentChild {
  const [glyph, tone] = GLYPHS[status];
  return h(
    "span",
    { class: `w-3 shrink-0 text-center text-xs leading-none ${tone}`, "aria-hidden": "true" },
    override ?? glyph,
  );
}

/** A path cut at its start when space runs out: the directory muted, the file name in full ink. */
export function pathLabel(path: string): ComponentChild {
  const cut = path.lastIndexOf("/") + 1;
  return h(
    "span",
    { class: "flex min-w-0 font-mono text-xs", title: path },
    cut > 0
      ? h(
          "span",
          // Right-to-left puts the ellipsis at the start; the `bdi` keeps the path in order.
          { class: "min-w-0 shrink-[999] truncate text-fg-secondary", dir: "rtl" },
          h("bdi", { dir: "ltr" }, path.slice(0, cut)),
        )
      : null,
    // Never shrinks for the directory's sake: any shrinking at all would draw an ellipsis.
    h("span", { class: "max-w-full shrink-0 truncate" }, path.slice(cut)),
  );
}

export function codeBlock(
  content: ComponentChildren,
  extra: { readonly key?: string; readonly ref?: Ref<HTMLPreElement>; readonly tone?: string } = {},
): ComponentChild {
  const { tone, ...props } = extra;
  return h("pre", { ...props, class: tone ? `${PRE} ${tone}` : PRE }, content);
}

/** The `⋯` menu, a native disclosure that Escape, an action or leaving it closes. */
export function overflowMenu(focusKey: string, items: readonly ComponentChild[]): ComponentChild {
  if (!items.some(Boolean)) return null;
  return h(
    "details",
    {
      key: focusKey,
      class: "relative shrink-0",
      onKeyDown: (event: KeyboardEvent) => {
        const menu = event.currentTarget as HTMLDetailsElement;
        if (event.key !== "Escape" || !menu.open) return;
        menu.open = false;
        menu.querySelector("summary")?.focus();
      },
      onClick: (event: Event) => {
        if (!(event.target as Element).closest("button")) return;
        const menu = event.currentTarget as HTMLDetailsElement;
        menu.open = false;
        menu.querySelector("summary")?.focus();
      },
      onFocusOut: (event: FocusEvent) => {
        const menu = event.currentTarget as HTMLDetailsElement;
        if (!menu.contains(event.relatedTarget as Node | null)) menu.open = false;
      },
    },
    h(
      "summary",
      {
        class: `${GHOST_BUTTON} list-none px-2 [&::-webkit-details-marker]:hidden`,
        "aria-label": "More actions",
        "data-focus": `menu:${focusKey}`,
      },
      h("span", { "aria-hidden": "true" }, "⋯"),
    ),
    h(
      "div",
      {
        class:
          "absolute top-full right-0 z-20 mt-1 flex w-max flex-col gap-0.5 rounded-md border border-line-control bg-bg-primary p-1.5 shadow-sm",
        // Takes the focus of a press that a browser does not give to the button itself.
        tabIndex: -1,
      },
      items,
    ),
  );
}

/** The label carries the state, so this is not a toggle button. */
export function pauseItem(
  focusKey: string,
  paused: boolean,
  callbacks: RenderCallbacks,
): ComponentChild {
  return h(
    "button",
    {
      key: "pause",
      type: "button",
      class: `${GHOST_BUTTON} w-full justify-start text-fg-primary`,
      "data-focus": `updates:${focusKey}`,
      onClick: () => callbacks.onTogglePause?.(),
    },
    paused ? "Resume updates" : "Pause updates",
  );
}

/** A link the sandboxed view cannot follow itself, so the host is asked to open it. */
export function externalLink(
  url: string,
  onOpen: RenderCallbacks["onOpenExternalLink"],
  props: { readonly class?: string; readonly title?: string; readonly "aria-label"?: string },
  ...children: ComponentChildren[]
): ComponentChild {
  return h(
    "a",
    {
      ...props,
      href: url,
      rel: "noreferrer",
      onClick: (event: Event) => {
        event.preventDefault();
        onOpen?.(url);
      },
    },
    ...children,
  );
}

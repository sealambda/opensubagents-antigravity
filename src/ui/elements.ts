// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, type ComponentChildren, h, type Ref } from "preact";
import type { RunState, ToolCallStatus } from "../shared/schema.js";
import type { SessionSort } from "./sessions.js";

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
  readonly onLoadTool?: (toolID: string) => void;
  readonly onTogglePause?: () => void;
  readonly onReconnect?: () => void;
  readonly onLoadWithoutDiffs?: () => void;
  readonly onSortChange?: (sort: SessionSort) => void;
  readonly onToggleCompleted?: (open: boolean) => void;
  readonly onAnnounce?: (message: string) => void;
  readonly onShowSubagents?: () => void;
  readonly onRetryDiff?: (() => void) | undefined;
}

export const BUTTON =
  "inline-flex min-h-6 min-w-6 shrink-0 items-center justify-center rounded-md border border-line-primary bg-bg-secondary px-2.5 text-xs font-medium enabled:hover:bg-bg-tertiary disabled:opacity-60 aria-pressed:border-ring-primary aria-pressed:bg-bg-tertiary aria-pressed:font-semibold aria-pressed:ring-1 aria-pressed:ring-ring-primary";
const PRE =
  "max-h-64 overflow-auto rounded-sm bg-bg-secondary px-3 py-2 font-mono text-xs wrap-anywhere whitespace-pre-wrap";
export const BADGE =
  "max-w-full truncate rounded-sm bg-bg-tertiary px-1.5 py-0.5 text-xs text-fg-secondary";
export const SUMMARY =
  "flex min-h-6 min-w-0 flex-wrap items-center gap-2 before:text-fg-tertiary before:content-['▸'] group-open:before:content-['▾']";
export const MUTED = "text-fg-secondary";
export const NOTE = "text-xs text-fg-secondary";

type Status = RunState | ToolCallStatus;

// Tailwind only generates classes it finds spelled out in full.
const STATUS_CLASS: Record<Status, string> = {
  pending: "bg-bg-secondary text-fg-secondary",
  streaming: "bg-bg-info text-fg-info",
  running: "bg-bg-info text-fg-info",
  completed: "bg-bg-success text-fg-success",
  succeeded: "bg-bg-success text-fg-success",
  error: "bg-bg-danger text-fg-danger",
  failed: "bg-bg-danger text-fg-danger",
  interrupted: "bg-bg-warning text-fg-warning",
  needs_input: "bg-bg-warning text-fg-warning",
};

/** A still dot beside the state's name, so colour is never the only cue. */
export function statusPill(status: Status, label: string): ComponentChild {
  return h(
    "span",
    {
      class: `inline-flex shrink-0 items-center gap-1 rounded-full px-2 text-xs font-medium before:size-1.5 before:rounded-full before:bg-current before:content-[''] ${STATUS_CLASS[status]}`,
    },
    label,
  );
}

/** A scrolling block of code, which the keyboard can reach and a screen reader can name. */
export function codeBlock(
  label: string,
  content: ComponentChildren,
  extra: { readonly key?: string; readonly ref?: Ref<HTMLPreElement>; readonly tone?: string } = {},
): ComponentChild {
  const { tone, ...props } = extra;
  return h(
    "pre",
    {
      ...props,
      class: tone ? `${PRE} ${tone}` : PRE,
      role: "region",
      "aria-label": label,
      tabIndex: 0,
    },
    content,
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

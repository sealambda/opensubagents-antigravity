// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, type ComponentChildren, h, render } from "preact";
import { AUX_PANE_TITLE, OPENCODE_URL, SEALAMBDA_URL } from "../shared/constants.js";
import type { SessionSummary, StatusDetailOutput, TurnPart } from "../shared/schema.js";
import {
  BADGE,
  BUTTON,
  externalLink,
  MUTED,
  NOTE,
  type RenderCallbacks,
  SUMMARY,
  statusPill,
} from "./elements.js";
import {
  formatCostLabel,
  formatDuration,
  incarnationOf,
  isSettledTurn,
  isTerminalState,
  STATE_LABELS,
} from "./helpers.js";
import type { SessionGroups, SessionSort } from "./sessions.js";
import { fileChip, patchText, type ToolLoad, Transcript, unlistedTools } from "./transcript.js";

export type { RenderCallbacks } from "./elements.js";

/** The logo URLs of the co-branding lockup, both drawn for the same background. */
export interface BrandMarks {
  readonly opencode: string;
  readonly sealambda: string;
}

export interface RenderOptions {
  readonly marks?: BrandMarks;
  /** The clock for elapsed and relative times; held still while updates are off. */
  readonly nowMs?: number;
  readonly bannerError?: string | null;
  readonly stopping?: boolean;
  readonly paused?: boolean;
  /** Updates halted for good, so only the reader can restart them. */
  readonly canReconnect?: boolean;
  /** The turn is too large to send with its changed files. */
  readonly canLoadWithoutDiffs?: boolean;
  /** The reader chose to load the turn without its changed files. */
  readonly diffsSkipped?: boolean;
  /** A Retry diff read is out, so another press would only restart it. */
  readonly retryingDiff?: boolean | undefined;
  /** The side pane's selection, which is known before its detail has loaded. */
  readonly selectedSessionID?: string | null;
  readonly toolLoads?: ReadonlyMap<string, ToolLoad>;
  /** The host accepts messages from the view, so the unscoped pane can ask the agent. */
  readonly canSendMessage?: boolean;
  readonly sending?: boolean;
}

/** What the side pane's session list shows. */
export interface Rail {
  /** False when the host gave no conversation, so no session may be shown. */
  readonly scoped: boolean;
  /** Null until the first list arrives. */
  readonly groups: SessionGroups | null;
  readonly sort: SessionSort;
  /** The reader's choice for the completed group; null follows the default. */
  readonly completedOpen: boolean | null;
  /** Sessions that finished and have not been opened since. */
  readonly unseen: ReadonlySet<string>;
}

const CARD = "flex min-w-0 flex-col gap-3 p-3";
const ROW = "flex flex-wrap items-center gap-2";
const BANNER = "rounded-md border p-2.5 wrap-anywhere whitespace-pre-line";
const EMPTY = "p-4 text-center text-fg-secondary";

const tokenFormat = new Intl.NumberFormat("en", {
  notation: "compact",
  maximumFractionDigits: 1,
});

const relativeFormat = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "narrow" });

function logo(alt: string, width: number, src: string | undefined): ComponentChild {
  return h("img", { class: "block shrink-0", alt, width, height: 20, src });
}

/**
 * The partner lockup of https://opencode.ai/brand, above the product name. A stroke is 4px at the
 * 16 × 20px minimum of the OpenCode logo: two strokes of clear space around the lockup, three on
 * each side of the ×. The links' negative margins keep their 24px hit areas out of that spacing.
 */
function brand(
  nameTag: "h1" | "p",
  marks: BrandMarks | undefined,
  callbacks: RenderCallbacks,
): ComponentChild {
  const open = callbacks.onOpenExternalLink;
  const mark = "inline-flex min-h-6 min-w-6 items-center justify-center";
  return h(
    "div",
    { key: "brand", class: "flex min-w-0 flex-col items-start" },
    h(
      "div",
      { class: "inline-flex shrink-0 items-center p-[8px]" },
      externalLink(
        OPENCODE_URL,
        open,
        { class: `${mark} -mx-[4px]`, "aria-label": "OpenCode" },
        logo("OpenCode", 16, marks?.opencode),
      ),
      h(
        "span",
        {
          class: "mx-[12px] text-[14px] leading-none text-fg-tertiary select-none",
          "aria-hidden": "true",
        },
        "×",
      ),
      externalLink(
        SEALAMBDA_URL,
        open,
        { class: `${mark} -mx-[2px]`, "aria-label": "Sealambda" },
        logo("Sealambda", 20, marks?.sealambda),
      ),
    ),
    h(
      "div",
      // The left edge of the lockup's marks.
      { class: "flex min-w-0 flex-col gap-0.5 px-[8px]" },
      h(nameTag, { class: "text-sm font-semibold leading-tight" }, AUX_PANE_TITLE),
      h(
        "p",
        { class: "text-xs leading-tight text-fg-secondary" },
        "by ",
        // A link within a line of text is exempt from the 24px target size (WCAG 2.2, SC 2.5.8).
        externalLink(
          SEALAMBDA_URL,
          open,
          { class: "underline hover:text-fg-primary" },
          "Sealambda",
        ),
      ),
    ),
  );
}

/** These controls take each other's place, so they share a focus key and focus carries over. */
function updatesButton(key: string, label: string, onClick: () => void): ComponentChild {
  return h(
    "button",
    { key, type: "button", class: BUTTON, "data-focus": "updates", onClick },
    label,
  );
}

function pauseButton(paused: boolean, callbacks: RenderCallbacks): ComponentChild {
  const label = paused ? "Resume updates" : "Pause updates";
  return updatesButton("pause", label, () => callbacks.onTogglePause?.());
}

function reconnectButton(callbacks: RenderCallbacks): ComponentChild {
  return updatesButton("reconnect", "Reconnect", () => callbacks.onReconnect?.());
}

function loadWithoutDiffsButton(callbacks: RenderCallbacks): ComponentChild {
  return updatesButton("without-diffs", "Load without diffs", () =>
    callbacks.onLoadWithoutDiffs?.(),
  );
}

function showSubagentsButton(callbacks: RenderCallbacks, sending: boolean): ComponentChild {
  return h(
    "button",
    {
      type: "button",
      class: `${BUTTON} aria-disabled:opacity-60`,
      // Not `disabled`, which would drop keyboard focus while sending.
      "aria-disabled": sending ? "true" : "false",
      "data-focus": "show-subagents",
      "aria-describedby": "show-subagents-note",
      onClick: () => sending || callbacks.onShowSubagents?.(),
    },
    "Ask agent in chat",
  );
}

/** What the reader can do about updates that failed. */
function recovery(callbacks: RenderCallbacks, options: RenderOptions): ComponentChild {
  if (!options.canReconnect && !options.canLoadWithoutDiffs) return null;
  return h(
    "div",
    { key: "recovery", class: ROW },
    options.canReconnect ? reconnectButton(callbacks) : null,
    options.canLoadWithoutDiffs ? loadWithoutDiffsButton(callbacks) : null,
  );
}

function errorBanner(message: string): ComponentChild {
  return h("div", { class: `${BANNER} border-line-danger bg-bg-danger text-fg-danger` }, message);
}

function telemetry(
  detail: StatusDetailOutput,
  callbacks: RenderCallbacks,
  options: RenderOptions,
  controls: ComponentChildren,
): ComponentChild {
  const { sessionID, messageID, state, turnToken: token } = detail;
  const incarnation = incarnationOf(detail);
  const stopKey = `stop:${sessionID}:${messageID}:${incarnation}`;
  const active = !isTerminalState(state);
  const end = active ? (options.nowMs ?? Date.now()) : (detail.completedAt ?? detail.updatedAt);
  return h(
    "div",
    { class: ROW },
    statusPill(state, STATE_LABELS[state]),
    detail.queued ? h("span", { key: "queued", class: BADGE }, "Queued") : null,
    h(
      "span",
      { class: "text-xs text-fg-tertiary tabular-nums", title: "Elapsed" },
      h("span", { class: "sr-only" }, "Elapsed time: "),
      formatDuration(end - detail.startedAt),
    ),
    h("span", { class: BADGE }, detail.model ?? "default model"),
    h(
      "span",
      { class: "text-xs text-fg-secondary tabular-nums" },
      // The cost covers every turn of the session, not only this one.
      detail.cost > 0 ? `Session ${formatCostLabel(detail.cost)}` : formatCostLabel(detail.cost),
    ),
    controls,
    !isSettledTurn(detail) && messageID
      ? h(
          "button",
          {
            // One button per prompt: a press or focus on it never carries over to the next one.
            key: stopKey,
            type: "button",
            class: `${BUTTON} ml-auto text-fg-danger`,
            // Not `disabled`, which would drop keyboard focus while stopping.
            "aria-disabled": options.stopping ? "true" : "false",
            "data-focus": stopKey,
            onClick: () =>
              options.stopping || callbacks.onStop?.({ sessionID, messageID, incarnation, token }),
          },
          options.stopping ? "Stopping…" : "Stop",
        )
      : null,
  );
}

function usage(detail: StatusDetailOutput): ComponentChild {
  const { tokens } = detail;
  const count = (value: number) => tokenFormat.format(value);
  const entries = [
    ["in", count(tokens.input)],
    ["out", count(tokens.output)],
    ["reasoning", count(tokens.reasoning)],
    ["cache r/w", `${count(tokens.cacheRead)} / ${count(tokens.cacheWrite)}`],
    ["cost", formatCostLabel(detail.cost)],
  ] as const;
  return h(
    "details",
    { class: `group text-xs ${MUTED}` },
    h("summary", { class: SUMMARY }, "Usage"),
    h("p", { class: "font-medium" }, "Session total"),
    h(
      "dl",
      { class: "grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 tabular-nums" },
      entries.map(([term, value]) => [h("dt", null, term), h("dd", null, value)]),
      h("dt", null, "session"),
      h("dd", null, h("code", { class: "font-mono wrap-anywhere select-all" }, detail.sessionID)),
    ),
  );
}

/** The line for pending requests the server left out to fit the result. */
function omitted(count: number, noun: string): ComponentChild {
  if (!count) return null;
  return h("p", null, `+ ${count} more pending ${noun}${count === 1 ? "" : "s"} in OpenCode`);
}

function pendingInput(detail: StatusDetailOutput): ComponentChild {
  const { pendingPermissions, pendingForms, state } = detail;
  const { omittedPermissionCount = 0, omittedFormCount = 0 } = detail;
  const blocked = state === "needs_input";
  const pending =
    pendingPermissions.length + pendingForms.length + omittedPermissionCount + omittedFormCount;
  if (!blocked && pending === 0) return null;
  const list = "flex list-disc flex-col gap-1 pl-4 text-fg-primary";
  return h(
    "div",
    {
      class:
        "flex flex-col items-start gap-1 rounded-md border-2 border-line-warning bg-bg-warning p-2.5 text-fg-warning wrap-anywhere",
    },
    h("strong", null, "OpenCode is waiting for your input"),
    detail.queued && blocked
      ? h("p", null, "Queued — an earlier turn in this session is waiting for input in OpenCode.")
      : null,
    pendingPermissions.length > 0
      ? h(
          "ul",
          { class: list, "aria-label": "Pending permissions" },
          pendingPermissions.map((permission) =>
            h(
              "li",
              { key: permission.id },
              h("strong", null, permission.action),
              " ",
              h("code", { class: "font-mono text-xs" }, permission.resource),
              permission.message ? h("div", { class: MUTED }, permission.message) : null,
            ),
          ),
        )
      : null,
    omitted(omittedPermissionCount, "approval request"),
    pendingForms.length > 0
      ? h(
          "ul",
          { class: list, "aria-label": "Pending forms" },
          pendingForms.map((form) =>
            h(
              "li",
              { key: form.id },
              h("strong", null, form.title),
              form.description ? h("div", { class: MUTED }, form.description) : null,
            ),
          ),
        )
      : null,
    omitted(omittedFormCount, "form"),
    h("p", null, "Session ", h("code", { class: "font-mono text-xs" }, detail.sessionID)),
    h("p", null, "Answer in OpenCode's TUI or web UI."),
  );
}

/** What a failed diff read leaves: the files of an earlier read of the turn, or none. */
export function diffFailedNote({ diffs }: StatusDetailOutput): string {
  return diffs.length > 0
    ? "Diff summary may be out of date (latest read failed)."
    : "Diff summary unavailable.";
}

function retryDiffButton(callbacks: RenderCallbacks, options: RenderOptions): ComponentChild {
  return h(
    "button",
    {
      type: "button",
      class: BUTTON,
      // Not `disabled`, which would drop keyboard focus while retrying.
      "aria-disabled": options.retryingDiff ? "true" : "false",
      "data-focus": "retry-diff",
      onClick: () => options.retryingDiff || callbacks.onRetryDiff?.(),
    },
    options.retryingDiff ? "Retrying diff…" : "Retry diff",
  );
}

function changedFiles(
  detail: StatusDetailOutput,
  callbacks: RenderCallbacks,
  options: RenderOptions,
): ComponentChildren {
  return [
    detail.diffs.length > 0
      ? h(
          "ul",
          { key: "files", class: "flex min-w-0 flex-col gap-1", "aria-label": "Modified files" },
          detail.diffs.map((diff) =>
            h(
              "li",
              { key: diff.file, class: "flex min-w-0 flex-col items-start" },
              fileChip(diff, detail.workspaceUri, callbacks),
              diff.patch
                ? h(
                    "details",
                    { class: "group w-full min-w-0 pl-2 text-xs" },
                    h("summary", { class: `${SUMMARY} ${MUTED}` }, `Patch (${diff.status})`),
                    patchText(diff),
                  )
                : null,
            ),
          ),
        )
      : null,
    detail.omittedDiffCount
      ? h(
          "p",
          { key: "omitted", class: NOTE },
          `Changed files not shown: ${detail.omittedDiffCount}`,
        )
      : null,
    detail.diffFailed
      ? h(
          "div",
          { key: "failed", class: ROW },
          h("p", { class: NOTE }, diffFailedNote(detail)),
          // Halted updates offer Reconnect instead.
          callbacks.onRetryDiff && !options.canReconnect
            ? retryDiffButton(callbacks, options)
            : null,
        )
      : null,
    options.diffsSkipped
      ? h(
          "p",
          { key: "skipped", class: NOTE },
          "Changed files were left out to fit the size limit.",
        )
      : null,
  ];
}

/** One turn: title, live telemetry, what blocks it, what it changed and what it did. */
function turnView(
  heading: "h1" | "h2",
  detail: StatusDetailOutput,
  callbacks: RenderCallbacks,
  options: RenderOptions,
  controls: ComponentChildren = null,
): ComponentChild {
  const titleID = `title-${detail.sessionID}`;
  const parts: readonly TurnPart[] =
    detail.parts.length === 0 && detail.text
      ? [{ type: "text", id: "response", text: detail.text, clipped: detail.textClipped }]
      : detail.parts;
  return h(
    "section",
    { key: detail.sessionID, class: "flex min-w-0 flex-col gap-3", "aria-labelledby": titleID },
    h(
      heading,
      {
        id: titleID,
        class: "text-base font-semibold wrap-anywhere",
        tabIndex: -1,
        "data-focus-fallback": "",
      },
      detail.title || "Subagent session",
    ),
    telemetry(detail, callbacks, options, controls),
    detail.queued && isTerminalState(detail.state)
      ? h("p", { key: "parked", class: NOTE }, "Still queued and has not run.")
      : null,
    usage(detail),
    pendingInput(detail),
    detail.error ? errorBanner(detail.error) : null,
    options.bannerError ? errorBanner(options.bannerError) : null,
    changedFiles(detail, callbacks, options),
    unlistedTools(parts, detail.workspaceUri, options.toolLoads, callbacks),
    parts.length > 0
      ? h(Transcript, {
          key: `transcript:${detail.messageID}`,
          parts,
          workspaceUri: detail.workspaceUri,
          headingBaseLevel: heading === "h1" ? 2 : 3,
          toolLoads: options.toolLoads,
          callbacks,
        })
      : null,
    parts.length === 0 && detail.state === "running"
      ? h("p", { class: MUTED }, "Waiting for output…")
      : null,
    detail.truncated
      ? h("p", { class: NOTE }, "Output truncated; open the session in OpenCode for all of it.")
      : null,
  );
}

/** Takes the focus of a control that disappeared, so it does not drop to the document. */
function fallbackText(className: string, message: string): ComponentChild {
  return h("p", { class: className, tabIndex: -1, "data-focus-fallback": "" }, message);
}

/** A card with no turn to show yet: waiting for the host, or reporting why nothing loaded. */
export function renderPlaceholder(
  root: HTMLElement,
  message: string,
  callbacks: RenderCallbacks = {},
  options: RenderOptions = {},
): void {
  render(
    h(
      "article",
      { class: CARD },
      brand("p", options.marks, callbacks),
      fallbackText(MUTED, message),
      options.bannerError ? errorBanner(options.bannerError) : null,
      recovery(callbacks, options),
    ),
    root,
  );
}

export function renderInlineCard(
  root: HTMLElement,
  detail: StatusDetailOutput,
  callbacks: RenderCallbacks = {},
  options: RenderOptions = {},
): void {
  const controls = [
    !isSettledTurn(detail) && !options.canReconnect
      ? pauseButton(options.paused ?? false, callbacks)
      : null,
    options.canReconnect ? reconnectButton(callbacks) : null,
    options.canLoadWithoutDiffs ? loadWithoutDiffsButton(callbacks) : null,
  ];
  render(
    h(
      "article",
      { class: CARD },
      brand("p", options.marks, callbacks),
      turnView("h1", detail, callbacks, options, controls),
    ),
    root,
  );
}

function relativeTime(timestamp: number, nowMs: number): string {
  const minutes = Math.round((timestamp - nowMs) / 60_000);
  if (Math.abs(minutes) < 60) return relativeFormat.format(minutes, "minute");
  const hours = Math.round(minutes / 60);
  if (Math.abs(hours) < 24) return relativeFormat.format(hours, "hour");
  return relativeFormat.format(Math.round(hours / 24), "day");
}

function sessionList(
  sessions: readonly SessionSummary[],
  unseen: ReadonlySet<string>,
  callbacks: RenderCallbacks,
  options: RenderOptions,
): ComponentChild {
  const nowMs = options.nowMs ?? Date.now();
  return h(
    "ul",
    { class: "flex min-w-0 flex-col gap-0.5" },
    sessions.map((session) => {
      const { sessionID } = session;
      const basename = session.directory.split("/").filter(Boolean).at(-1) ?? session.directory;
      const current = sessionID === options.selectedSessionID;
      return h(
        "li",
        { key: sessionID },
        h(
          "button",
          {
            type: "button",
            // The accent bar, not the faint tint, is what marks the selection at 3:1 or more.
            class: `flex min-h-6 w-full min-w-0 flex-col gap-1 rounded-md border-l-[3px] px-2 py-1.5 text-left hover:bg-bg-secondary aria-[current=true]:bg-bg-tertiary ${current ? "border-l-ring-primary" : "border-l-transparent"}`,
            "aria-current": current ? "true" : "false",
            "data-focus": `session:${sessionID}`,
            onClick: () => callbacks.onSelectSession?.(sessionID),
          },
          h(
            "span",
            { class: "flex w-full min-w-0 items-center gap-2" },
            h(
              "span",
              { class: `min-w-0 truncate ${current ? "font-semibold" : "font-medium"}` },
              session.title,
            ),
            unseen.has(sessionID)
              ? h(
                  "span",
                  { class: "shrink-0 rounded-full border border-line-primary px-1.5 text-xs" },
                  "New",
                )
              : null,
          ),
          h(
            "span",
            { class: "flex flex-wrap items-center gap-2 text-xs text-fg-tertiary" },
            statusPill(session.state, STATE_LABELS[session.state]),
            session.model ? h("span", { class: BADGE }, session.model) : null,
            h("span", { class: "max-w-full min-w-0 truncate" }, basename),
            h("span", null, relativeTime(session.activityAt, nowMs)),
          ),
        ),
      );
    }),
  );
}

function sessionGroups(rail: Rail, callbacks: RenderCallbacks, options: RenderOptions) {
  const { groups, unseen } = rail;
  if (!groups) return h("p", { class: EMPTY }, "Loading sessions…");
  const { active, completed } = groups;
  if (active.length + completed.length === 0) {
    return h("p", { class: EMPTY }, "No OpenCode sessions yet.");
  }
  const open = rail.completedOpen ?? active.length === 0;
  return [
    active.length > 0
      ? h(
          "div",
          { key: "active" },
          h("h2", { class: "px-2 py-1 text-xs font-semibold text-fg-secondary" }, "Active"),
          sessionList(active, unseen, callbacks, options),
        )
      : null,
    completed.length > 0
      ? h(
          "details",
          { key: "completed", class: "group", open },
          h(
            "summary",
            {
              class: `${SUMMARY} px-2`,
              "data-focus": "completed",
              // The `open` prop stays the one source of truth.
              onClick: (event: Event) => {
                event.preventDefault();
                callbacks.onToggleCompleted?.(!open);
              },
            },
            h(
              "h2",
              { class: "text-xs font-semibold text-fg-secondary" },
              `Completed (${completed.length})`,
            ),
          ),
          sessionList(completed, unseen, callbacks, options),
        )
      : null,
  ];
}

function sortSelect(sort: SessionSort, callbacks: RenderCallbacks): ComponentChild {
  return h(
    "label",
    { class: "flex items-center gap-1 text-xs text-fg-secondary" },
    "Sort",
    h(
      "select",
      {
        class: "min-h-6 rounded-md border border-line-primary bg-bg-secondary px-1 text-fg-primary",
        value: sort,
        "data-focus": "sort",
        onChange: (event: Event) => {
          const { value } = event.currentTarget as HTMLSelectElement;
          callbacks.onSortChange?.(value === "created" ? "created" : "activity");
        },
      },
      h("option", { value: "activity" }, "Recent activity"),
      h("option", { value: "created" }, "Created"),
    ),
  );
}

export function renderSidePane(
  root: HTMLElement,
  rail: Rail,
  selectedDetail: StatusDetailOutput | null,
  callbacks: RenderCallbacks = {},
  options: RenderOptions = {},
): void {
  if (!rail.scoped) {
    render(
      h(
        "div",
        { class: CARD },
        brand("h1", options.marks, callbacks),
        fallbackText(EMPTY, "Ask the agent to show this conversation's OpenCode subagents."),
        options.canSendMessage
          ? h(
              "div",
              { class: "flex flex-col items-center gap-2" },
              h(
                "p",
                { id: "show-subagents-note", class: `${NOTE} text-center` },
                "Sends a message to this chat right away asking the agent to run status({}).",
              ),
              showSubagentsButton(callbacks, options.sending ?? false),
            )
          : null,
        options.bannerError ? errorBanner(options.bannerError) : null,
        recovery(callbacks, options),
      ),
      root,
    );
    return;
  }

  let pane: ComponentChildren;
  if (selectedDetail) {
    pane = turnView("h2", selectedDetail, callbacks, options);
  } else {
    pane = [
      options.bannerError ? errorBanner(options.bannerError) : null,
      // Reconnect already sits in the list's header here.
      options.canLoadWithoutDiffs ? h("div", null, loadWithoutDiffsButton(callbacks)) : null,
      fallbackText(
        EMPTY,
        options.selectedSessionID
          ? options.bannerError
            ? "Could not load this session."
            : "Loading session…"
          : "Select a session to inspect live tools, diffs, and transcript",
      ),
    ];
  }

  render(
    h(
      "div",
      // The floor lets an auto-sized inline frame grow: 100dvh alone reports its current height.
      {
        class:
          "grid grid-cols-1 sm:h-[max(100dvh,32rem)] sm:grid-cols-[minmax(14rem,18rem)_minmax(0,1fr)]",
      },
      h(
        "div",
        {
          class:
            "flex max-h-[32rem] min-w-0 flex-col border-b border-line-primary sm:max-h-none sm:min-h-0 sm:border-r sm:border-b-0",
        },
        h(
          "header",
          { class: "flex flex-col gap-2 p-1" },
          brand("h1", options.marks, callbacks),
          h(
            "div",
            { class: `${ROW} px-2` },
            sortSelect(rail.sort, callbacks),
            options.canReconnect
              ? reconnectButton(callbacks)
              : pauseButton(options.paused ?? false, callbacks),
          ),
        ),
        h(
          "nav",
          // The padding keeps focus outlines inside the box that clips them.
          { class: "min-h-0 overflow-auto p-1.5", "aria-label": "Subagent sessions" },
          sessionGroups(rail, callbacks, options),
        ),
      ),
      h("div", { class: "min-w-0 p-3 sm:min-h-0 sm:overflow-auto" }, pane),
    ),
    root,
  );
}

/** Removes the view, so that its components run their cleanups. */
export function unmount(root: HTMLElement): void {
  render(null, root);
}

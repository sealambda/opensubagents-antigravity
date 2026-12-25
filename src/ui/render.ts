// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, type ComponentChildren, h, render } from "preact";
import { useState } from "preact/hooks";
import { AUX_PANE_TITLE, OPENCODE_URL, SEALAMBDA_URL } from "../shared/constants.js";
import type {
  RetryView,
  SessionSummary,
  StatusDetailOutput,
  TurnOutline,
  TurnPart,
  TurnUserPart,
} from "../shared/schema.js";
import { cleanSessionTitle } from "../shared/title.js";
import { type ChangesOptions, changesTray } from "./changes.js";
import {
  InlineCardHeader,
  InlinePlaceholderHeader,
  TurnDashboard,
  usageGrid,
} from "./dashboard.js";
import {
  BUTTON,
  externalLink,
  GHOST_BUTTON,
  MUTED,
  NOTE,
  overflowMenu,
  pauseItem,
  type RenderCallbacks,
  separator,
  statusGlyph,
  TRIANGLE_SUMMARY,
} from "./elements.js";
import {
  basenameOf,
  formatDuration,
  isSettledTurn,
  isTerminalState,
  parseModel,
  STATE_LABELS,
} from "./helpers.js";
import type { SessionGroups } from "./sessions.js";
import {
  activitySummary,
  ResultPreview,
  type ToolLoad,
  Transcript,
  UserPrompt,
  unlistedTools,
} from "./transcript.js";

export type { RenderCallbacks } from "./elements.js";

/** The logo URLs of the co-branding lockup, both drawn for the same background. */
export interface BrandMarks {
  readonly opencode: string;
  readonly sealambda: string;
}

export interface RenderOptions extends ChangesOptions {
  readonly marks?: BrandMarks;
  /** The clock for elapsed and relative times; held still while updates are off. */
  readonly nowMs?: number;
  readonly bannerError?: string | null;
  readonly stopping?: boolean;
  readonly paused?: boolean;
  /** The turn is too large to send with its changed files. */
  readonly canLoadWithoutDiffs?: boolean;
  /** The side pane's selection, which is known before its detail has loaded. */
  readonly selectedSessionID?: string | null;
  /** The turn the side pane is held on; null follows the latest one. */
  readonly pinnedMessageID?: string | null;
  /** A narrow side pane shows the detail instead of the list. */
  readonly drilledIn?: boolean;
  readonly turnsOpen?: boolean;
  /** Show the prose as its Markdown source. */
  readonly raw?: boolean;
  /** The prompt of the `start` call, shown until the server sends it back. */
  readonly prompt?: string | null;
  /** The optional `title` of the `start` call, shown in the placeholder before load. */
  readonly promptTitle?: string | null;
  readonly toolLoads?: ReadonlyMap<string, ToolLoad>;
  /** Queued follow-ups whose withdrawal is under way, by message ID. */
  readonly withdrawing?: ReadonlySet<string>;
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
  /** The reader's choice for the completed group; null follows the default. */
  readonly completedOpen: boolean | null;
  /** Sessions that finished and have not been opened since. */
  readonly unseen: ReadonlySet<string>;
}

const CARD = "flex min-w-0 flex-col gap-4 p-4";
const ALERT =
  "flex min-w-0 flex-col gap-1.5 rounded-r-md border-l-[3px] px-4 py-3 wrap-anywhere whitespace-pre-line";
const WARNING = `${ALERT} border-fg-warning bg-alert-warning-bg`;
const DANGER = `${ALERT} border-fg-danger bg-alert-danger-bg`;
const EMPTY = "p-4 text-center text-fg-secondary";
const HOUR_MS = 3_600_000;

const clockFormat = new Intl.DateTimeFormat("en", {
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
const relativeFormat = new Intl.RelativeTimeFormat("en", { numeric: "auto", style: "narrow" });

/** https://opencode.ai/brand sets the sizes: the OpenCode mark is 16 × 20px at the least. */
function logo(alt: string, size: string, width: number, src: string | undefined): ComponentChild {
  return h("img", { class: `block shrink-0 ${size}`, alt, width, height: 20, src });
}

/**
 * The partner lockup of https://opencode.ai/brand. A stroke is 4px at the 16 × 20px minimum of the
 * OpenCode logo: two strokes of clear space around the lockup, three on each side of the ×. The
 * links' negative margins keep their 24px hit areas out of that spacing.
 */
function brand(marks: BrandMarks | undefined, callbacks: RenderCallbacks): ComponentChild {
  const open = callbacks.onOpenExternalLink;
  const mark = "inline-flex min-h-6 min-w-6 items-center justify-center";
  return h(
    "footer",
    { key: "brand", class: "shrink-0 border-t border-line-primary" },
    h(
      "div",
      { class: "inline-flex items-center p-[8px]" },
      externalLink(
        OPENCODE_URL,
        open,
        { class: `${mark} -mx-[4px]`, "aria-label": "OpenCode" },
        logo("OpenCode", "h-[20px] w-[16px]", 16, marks?.opencode),
      ),
      h(
        "span",
        {
          class: "mx-[12px] text-[14px] leading-none text-fg-secondary select-none",
          "aria-hidden": "true",
        },
        "×",
      ),
      externalLink(
        SEALAMBDA_URL,
        open,
        { class: `${mark} -mx-[2px]`, "aria-label": "Sealambda" },
        logo("Sealambda", "h-[20px] w-[20px]", 20, marks?.sealambda),
      ),
    ),
  );
}

function actionButton(focusKey: string, label: string, onClick: () => void): ComponentChild {
  return h(
    "button",
    { key: focusKey, type: "button", class: BUTTON, "data-focus": focusKey, onClick },
    label,
  );
}

/** The host's errors, and what the reader can do about updates that stopped. */
function banner(callbacks: RenderCallbacks, options: RenderOptions): ComponentChild {
  const { bannerError, canReconnect, canLoadWithoutDiffs } = options;
  if (!bannerError && !canReconnect && !canLoadWithoutDiffs) return null;
  return h(
    "div",
    { key: "banner", class: "flex min-w-0 flex-col items-start gap-2" },
    bannerError ? h("p", { class: `${DANGER} w-full`, "data-alert": "" }, bannerError) : null,
    canReconnect ? actionButton("reconnect", "Reconnect", () => callbacks.onReconnect?.()) : null,
    canLoadWithoutDiffs
      ? actionButton("without-diffs", "Load without diffs", () => callbacks.onLoadWithoutDiffs?.())
      : null,
  );
}

function retryAlert(retry: RetryView, nowMs: number): ComponentChild {
  const wait = retry.at - nowMs;
  let next = "Retrying now…";
  if (wait > 0) {
    const countdown =
      wait < HOUR_MS ? ` (in ${formatDuration(Math.ceil(wait / 1000) * 1000)})` : "";
    next = `Next at ${clockFormat.format(retry.at)}${countdown}`;
  }
  return h(
    "div",
    { key: "retry", class: WARNING, "data-alert": "" },
    h(
      "div",
      {
        class: "flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-sm tabular-nums",
      },
      h(
        "p",
        { class: "inline-flex items-center gap-1.5 font-semibold" },
        h("span", { "aria-hidden": "true" }, "▲"),
        `Retrying (attempt ${retry.attempt})`,
      ),
      h("p", { class: NOTE }, next),
    ),
    h(
      "p",
      { class: "flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm" },
      retry.status === undefined
        ? null
        : h("strong", { class: "shrink-0 font-mono text-xs" }, `HTTP ${retry.status}`),
      retry.status === undefined ? null : " ",
      h("span", null, retry.message),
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
  const list = "flex list-disc flex-col gap-1 pl-4";
  return h(
    "div",
    { key: "pending", class: `${WARNING} flex flex-col items-start gap-1`, "data-alert": "" },
    h("strong", null, "OpenCode is waiting for your input"),
    detail.queued && blocked
      ? h("p", null, "Queued. An earlier turn in this session is waiting for input in OpenCode.")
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

/** Everything abnormal about a turn, above its prompt and trace. */
function alerts(detail: StatusDetailOutput, nowMs: number): ComponentChild[] {
  const { state, retry, error, errorStatus } = detail;
  return [
    state === "retrying" && retry ? retryAlert(retry, nowMs) : null,
    state !== "retrying" && (error || errorStatus !== undefined)
      ? h(
          "div",
          { key: "error", class: DANGER, "data-alert": "" },
          h(
            "p",
            { class: "flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-sm" },
            errorStatus === undefined
              ? null
              : h("strong", { class: "shrink-0 font-mono text-xs" }, `HTTP ${errorStatus}`),
            errorStatus === undefined ? null : " ",
            h("span", null, error || "Request failed."),
          ),
        )
      : null,
    pendingInput(detail),
  ];
}

/** The session's other turns, and the way back from one of them. */
function turnOutline(
  detail: StatusDetailOutput,
  callbacks: RenderCallbacks,
  options: RenderOptions,
): ComponentChild {
  // In delivery order, as the server lists them: a queued prompt's send time can be older.
  const turns = detail.turns ?? [];
  const others = turns.filter((turn) => turn.messageID !== detail.messageID);
  const pinned = options.pinnedMessageID ?? null;
  const away = pinned !== null && pinned !== turns.at(-1)?.messageID;
  if (!away && others.length === 0) return null;
  const hidden = detail.omittedTurnCount ?? 0;
  const open = options.turnsOpen ?? false;
  const item = (turn: TurnOutline) =>
    h(
      "li",
      { key: turn.messageID },
      h(
        "button",
        {
          type: "button",
          class:
            "flex min-h-7 w-full min-w-0 items-center gap-2 rounded-sm px-2 text-left text-sm hover:bg-bg-secondary",
          "data-focus": `turn:${turn.messageID}`,
          onClick: () => callbacks.onSelectTurn?.(turn.messageID),
        },
        h("span", { class: "shrink-0 tabular-nums" }, `Turn ${hidden + turns.indexOf(turn) + 1}`),
        separator(),
        h("span", { class: `min-w-0 grow truncate ${MUTED}` }, cleanSessionTitle(turn.preview)),
        separator(),
        statusGlyph(turn.state),
        h("span", { class: "sr-only" }, STATE_LABELS[turn.state]),
      ),
    );
  return h(
    "div",
    { key: "turns", class: "flex min-w-0 flex-col items-start gap-1" },
    away
      ? h(
          "button",
          {
            key: "latest-turn",
            type: "button",
            class: `${GHOST_BUTTON} -ml-2.5 text-fg-primary`,
            "data-focus": "latest-turn",
            onClick: () => callbacks.onSelectTurn?.(null),
          },
          "Back to latest turn",
        )
      : null,
    others.length > 0
      ? h(
          "details",
          { key: "earlier", class: "group w-full min-w-0", open },
          h(
            "summary",
            {
              class: `${TRIANGLE_SUMMARY} text-sm ${MUTED}`,
              "data-focus": "turns",
              // The `open` prop stays the one source of truth.
              onClick: (event: Event) => {
                event.preventDefault();
                callbacks.onToggleTurns?.(!open);
              },
            },
            `Earlier turns (${hidden + others.length})`,
          ),
          h("ol", { class: "min-w-0" }, others.map(item)),
          hidden ? h("p", { class: NOTE }, `Older turns not listed: ${hidden}`) : null,
        )
      : null,
  );
}

/** One turn, in top-first hierarchy: control dashboard, alerts, earlier turns, prompt, trace, changes. */
function turnView(
  heading: "h1" | "h2",
  detail: StatusDetailOutput,
  callbacks: RenderCallbacks,
  options: RenderOptions,
  slots: { readonly banner: ComponentChild; readonly outline: ComponentChild },
): ComponentChild {
  const { sessionID, messageID } = detail;
  const titleID = `title-${sessionID}`;
  const parts = turnPartsOf(detail, options.prompt);
  const prose = parts.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n\n");
  const nowMs = options.nowMs ?? Date.now();
  return h(
    "section",
    { key: sessionID, class: "flex min-w-0 flex-col gap-4", "aria-labelledby": titleID },
    h(TurnDashboard, {
      key: `dashboard:${sessionID}:${messageID}`,
      heading,
      titleID,
      detail,
      prose,
      raw: options.raw ?? false,
      paused: options.paused ?? false,
      pausable: !options.canReconnect && (heading === "h2" || !isSettledTurn(detail)),
      stopping: options.stopping ?? false,
      nowMs,
      callbacks,
    }),
    detail.queued && isTerminalState(detail.state)
      ? h("p", { key: "parked", class: NOTE }, "Still queued and has not run.")
      : null,
    alerts(detail, nowMs),
    slots.banner,
    slots.outline,
    unlistedTools(parts, detail.workspaceUri, options.toolLoads, callbacks),
    parts.length > 0
      ? h(Transcript, {
          key: `transcript:${messageID}`,
          parts,
          workspaceUri: detail.workspaceUri,
          headingBaseLevel: heading === "h1" ? 2 : 3,
          toolLoads: options.toolLoads,
          raw: options.raw ?? false,
          withdrawing: options.withdrawing,
          callbacks,
        })
      : null,
    parts.every((part) => part.type === "user") && detail.state === "running"
      ? h("p", { key: "waiting", class: MUTED }, "Waiting for output…")
      : null,
    changesTray(detail, callbacks, options),
    detail.truncated
      ? h(
          "p",
          { key: "truncated", class: NOTE },
          "Output truncated; open the session in OpenCode for all of it.",
        )
      : null,
  );
}

/** Takes the focus of a control that disappeared, so it does not drop to the document. */
function fallbackText(className: string, message: string): ComponentChild {
  return h("p", { class: className, tabIndex: -1, "data-focus-fallback": "" }, message);
}

const INLINE_CARD_ROOT = "flex min-h-40 min-w-0 flex-col";
const INLINE_ROW_SUMMARY = `${TRIANGLE_SUMMARY} px-4 py-2 text-xs font-medium text-fg-secondary hover:text-fg-primary`;
const INLINE_TAIL_ROWS = 3;

function turnPartsOf(
  detail: StatusDetailOutput,
  prompt: string | null | undefined,
): readonly TurnPart[] {
  const own: readonly TurnPart[] =
    detail.parts.length === 0 && detail.text
      ? [{ type: "text", id: "response", text: detail.text, clipped: detail.textClipped }]
      : detail.parts;
  return prompt && !own.some((part) => part.type === "user")
    ? [{ type: "user", id: "prompt", text: prompt }, ...own]
    : own;
}

/**
 * Compact inline card body + bottom disclosure rows. Keeps resting height around 300–400 px
 * without internal scroll traps while letting the reader expand full activity, diffs, and prompt
 * + usage directly inline.
 */
function InlineCard(props: {
  readonly detail: StatusDetailOutput;
  readonly callbacks: RenderCallbacks;
  readonly options: RenderOptions;
}): ComponentChild {
  const { detail, callbacks, options } = props;
  const [activityOpen, setActivityOpen] = useState(false);
  const { sessionID, messageID } = detail;
  const titleID = `title-${sessionID}`;
  const parts = turnPartsOf(detail, options.prompt);
  const initialPrompt = parts.find(
    (part): part is TurnUserPart => part.type === "user" && part.queued !== true,
  );
  const activityParts = parts.filter((part) => part !== initialPrompt);
  const textParts = activityParts.filter((part) => part.type === "text");
  const finalText = textParts.at(-1);
  const prose = textParts.map((part) => part.text).join("\n\n");
  const nowMs = options.nowMs ?? Date.now();
  const settled = isSettledTurn(detail);
  const terminal = isTerminalState(detail.state);
  const unlisted = unlistedTools(activityParts, detail.workspaceUri, options.toolLoads, callbacks);
  const hasActivity = activityParts.length > 0 || unlisted !== null;
  const stepSummary = activitySummary(activityParts);
  const workspace = basenameOf(detail.directory);

  let preview: ComponentChild = null;
  if (terminal && finalText) {
    preview = h(
      "section",
      { key: "result", "aria-label": "Result" },
      h(ResultPreview, {
        key: `result:${messageID}:${finalText.id}`,
        id: `${messageID ?? sessionID}-${finalText.id}`,
        text: finalText.text,
        clipped: finalText.clipped,
        raw: options.raw ?? false,
        headingBaseLevel: 2,
        callbacks,
      }),
    );
  } else if (!activityOpen) {
    if (activityParts.length > 0) {
      preview = h(
        "div",
        { key: "preview", class: "flex min-w-0 flex-col gap-2" },
        unlisted,
        h(Transcript, {
          key: `tail:${messageID}`,
          parts: activityParts,
          workspaceUri: detail.workspaceUri,
          headingBaseLevel: 2,
          toolLoads: options.toolLoads,
          raw: options.raw ?? false,
          withdrawing: options.withdrawing,
          callbacks,
          follow: false,
          tailLimit: INLINE_TAIL_ROWS,
        }),
      );
    } else if (unlisted) {
      preview = unlisted;
    } else if (!terminal) {
      preview = h(
        "p",
        { key: "waiting", class: `flex min-h-12 items-center ${MUTED}` },
        "Waiting for output…",
      );
    }
  }

  return h(
    "div",
    { class: "contents" },
    h(InlineCardHeader, {
      key: "card-header",
      titleID,
      detail,
      prose,
      raw: options.raw ?? false,
      paused: options.paused ?? false,
      pausable: !options.canReconnect && !settled,
      stopping: options.stopping ?? false,
      nowMs,
      callbacks,
    }),
    h(
      "div",
      { class: "flex min-w-0 flex-col gap-3 p-4" },
      detail.queued && terminal
        ? h("p", { key: "parked", class: NOTE }, "Still queued and has not run.")
        : null,
      alerts(detail, nowMs),
      banner(callbacks, options),
      preview,
    ),
    hasActivity
      ? h(
          "details",
          {
            key: `activity:${messageID}`,
            class: "group min-w-0 border-t border-line-subtle",
            open: activityOpen,
            onToggle: (event: Event) => {
              setActivityOpen((event.currentTarget as HTMLDetailsElement).open);
            },
          },
          h(
            "summary",
            { class: INLINE_ROW_SUMMARY, "data-focus": "activity" },
            h("span", null, "Activity"),
            stepSummary
              ? [separator(), h("span", { class: `ml-auto tabular-nums ${NOTE}` }, stepSummary)]
              : null,
          ),
          activityOpen
            ? h(
                "div",
                { class: "flex min-w-0 flex-col gap-3 px-4 pb-3" },
                unlisted,
                activityParts.length > 0
                  ? h(Transcript, {
                      key: `transcript:${messageID}`,
                      parts: activityParts,
                      workspaceUri: detail.workspaceUri,
                      headingBaseLevel: 2,
                      toolLoads: options.toolLoads,
                      raw: options.raw ?? false,
                      withdrawing: options.withdrawing,
                      callbacks,
                      follow: false,
                    })
                  : null,
              )
            : null,
        )
      : null,
    changesTray(detail, callbacks, { ...options, defaultOpen: false, variant: "row" }),
    h(
      "details",
      {
        key: `prompt-usage:${messageID}`,
        class: "group min-w-0 border-t border-line-subtle",
      },
      h(
        "summary",
        { class: INLINE_ROW_SUMMARY, "data-focus": "prompt-usage" },
        h("span", null, "Prompt & usage"),
        separator(),
        h(
          "span",
          { class: `ml-auto truncate font-mono ${NOTE}`, title: detail.directory },
          workspace,
        ),
      ),
      h(
        "div",
        { class: "flex min-w-0 flex-col gap-3 px-4 pb-3" },
        initialPrompt ? h(UserPrompt, { part: initialPrompt }) : null,
        usageGrid(detail),
      ),
    ),
    detail.truncated
      ? h(
          "p",
          { key: "truncated", class: `${NOTE} border-t border-line-subtle px-4 py-2` },
          "Output truncated; open the session in OpenCode for all of it.",
        )
      : null,
  );
}

/** A card with no turn to show yet: shares the inline card skeleton so load never remounts. */
export function renderPlaceholder(
  root: HTMLElement,
  message: string,
  callbacks: RenderCallbacks = {},
  options: RenderOptions = {},
): void {
  const { prompt, promptTitle } = options;
  const titleID = "title-placeholder";
  const heading =
    cleanSessionTitle(promptTitle ?? "") || cleanSessionTitle(prompt ?? "") || "Subagent";
  const statusLabel = prompt || promptTitle ? "Starting" : "Waiting";
  render(
    h(
      "div",
      { class: "@container" },
      h(
        "article",
        { class: INLINE_CARD_ROOT, "aria-labelledby": titleID },
        h(InlinePlaceholderHeader, { key: "card-header", titleID, title: heading, statusLabel }),
        h(
          "div",
          { class: "flex min-w-0 flex-col gap-3 p-4" },
          fallbackText(`flex min-h-12 items-center ${MUTED}`, message),
          banner(callbacks, options),
        ),
        prompt
          ? h(
              "details",
              { class: "group min-w-0 border-t border-line-subtle" },
              h("summary", { class: INLINE_ROW_SUMMARY, "data-focus": "prompt-usage" }, "Prompt"),
              h(
                "div",
                { class: "px-4 pb-3" },
                h(UserPrompt, { part: { type: "user", id: "prompt", text: prompt } }),
              ),
            )
          : null,
      ),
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
  render(
    h(
      "div",
      { class: "@container" },
      h(
        "article",
        { class: INLINE_CARD_ROOT, "aria-labelledby": `title-${detail.sessionID}` },
        h(InlineCard, { key: detail.sessionID, detail, callbacks, options }),
      ),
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

// The bar of a row that wants attention; the selection has its own on the other rows.
const ROW_BARS: Partial<Record<SessionSummary["state"], string>> = {
  retrying: "border-l-fg-warning",
  needs_input: "border-l-fg-warning",
  failed: "border-l-fg-danger",
};

function sessionList(
  sessions: readonly SessionSummary[],
  unseen: ReadonlySet<string>,
  callbacks: RenderCallbacks,
  options: RenderOptions,
): ComponentChild {
  const nowMs = options.nowMs ?? Date.now();
  return h(
    "ul",
    { class: "flex min-w-0 flex-col gap-2" },
    sessions.map((session) => {
      const { sessionID, state, error } = session;
      const basename = basenameOf(session.directory);
      const parsed = parseModel(session.model);
      const modelShort = parsed.effort ? `${parsed.model} (${parsed.effort})` : parsed.model;
      const current = sessionID === options.selectedSessionID;
      const bar = ROW_BARS[state] ?? (current ? "border-l-ring-primary" : "border-l-transparent");
      return h(
        "li",
        { key: sessionID },
        h(
          "button",
          {
            type: "button",
            // The outline, not the faint tint, is what marks the selection at 3:1 or more.
            class: `flex min-h-7 w-full min-w-0 flex-col gap-1.5 rounded-md border-l-[3px] px-3 py-2.5 text-left hover:bg-bg-secondary aria-[current=true]:bg-bg-secondary aria-[current=true]:ring-1 aria-[current=true]:ring-line-control aria-[current=true]:ring-inset ${bar}`,
            "aria-current": current ? "true" : "false",
            "data-focus": `session:${sessionID}`,
            onClick: () => callbacks.onSelectSession?.(sessionID),
          },
          h(
            "span",
            { class: "flex w-full min-w-0 items-center gap-2 text-sm" },
            statusGlyph(state),
            h(
              "span",
              { class: `min-w-0 grow truncate ${current ? "font-semibold" : "font-medium"}` },
              cleanSessionTitle(session.title) || sessionID,
            ),
            unseen.has(sessionID)
              ? [separator(), h("span", { class: "shrink-0 text-xs font-semibold" }, "New")]
              : null,
            separator(),
            h(
              "span",
              { class: `shrink-0 text-xs tabular-nums ${MUTED}` },
              relativeTime(session.activityAt, nowMs),
            ),
          ),
          separator(),
          h(
            "span",
            {
              class: `flex w-full min-w-0 flex-wrap items-baseline justify-between gap-x-2 gap-y-0.5 text-xs ${MUTED}`,
            },
            h(
              "span",
              { class: "flex max-w-full min-w-0 items-baseline gap-1.5" },
              h("span", { class: "shrink-0 font-medium" }, STATE_LABELS[state]),
              session.model
                ? [
                    separator(),
                    h("span", { class: "min-w-0 truncate", title: session.model }, modelShort),
                  ]
                : null,
            ),
            separator(),
            h(
              "span",
              { class: "max-w-full min-w-0 truncate font-mono", title: session.directory },
              basename,
            ),
          ),
          error && (state === "retrying" || state === "failed")
            ? [
                separator(),
                h(
                  "span",
                  {
                    class: `w-full truncate text-xs ${state === "failed" ? "text-fg-danger" : "text-fg-warning"}`,
                  },
                  error,
                ),
              ]
            : null,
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
  return h(
    "div",
    { class: "flex min-w-0 flex-col gap-4" },
    active.length > 0
      ? h(
          "div",
          { key: "active", class: "flex min-w-0 flex-col gap-2" },
          h("h2", { class: `px-1 text-xs font-semibold ${MUTED}` }, "Active"),
          sessionList(active, unseen, callbacks, options),
        )
      : null,
    completed.length > 0
      ? h(
          "details",
          { key: "completed", class: "group flex min-w-0 flex-col gap-2", open },
          h(
            "summary",
            {
              class: `${TRIANGLE_SUMMARY} px-1 text-xs font-semibold ${MUTED}`,
              "data-focus": "completed",
              // The `open` prop stays the one source of truth.
              onClick: (event: Event) => {
                event.preventDefault();
                callbacks.onToggleCompleted?.(!open);
              },
            },
            `Completed (${completed.length})`,
          ),
          h("div", { class: "pt-1" }, sessionList(completed, unseen, callbacks, options)),
        )
      : null,
  );
}

/**
 * The way back to the list, shown where only one of list and detail fits. A shown turn has its own
 * menu right below, so `menu` is for a detail without one.
 */
function backBar(
  rail: Rail,
  callbacks: RenderCallbacks,
  options: RenderOptions,
  menu: boolean,
): ComponentChild {
  const active = rail.groups?.active.length ?? 0;
  const total = active + (rail.groups?.completed.length ?? 0);
  const summary = active > 0 ? `${active} active of ${total}` : `${total} total`;
  return h(
    "div",
    {
      class:
        "sticky top-0 z-10 flex items-center justify-between gap-3 border-b border-line-primary bg-bg-primary px-3 py-2 @split:hidden",
    },
    h(
      "div",
      { class: "flex min-w-0 items-center gap-2" },
      h(
        "button",
        {
          key: "back",
          type: "button",
          class: `${GHOST_BUTTON} -ml-2 text-fg-primary`,
          "data-focus": "back",
          onClick: () => callbacks.onShowList?.(),
        },
        "‹ Sessions",
      ),
      h("span", { class: `truncate text-xs tabular-nums ${MUTED}` }, summary),
    ),
    menu
      ? overflowMenu("bar", [
          options.canReconnect ? null : pauseItem("bar", options.paused ?? false, callbacks),
        ])
      : null,
  );
}

function unscopedPane(callbacks: RenderCallbacks, options: RenderOptions): ComponentChildren {
  return [
    h(
      "div",
      { class: CARD },
      h("h1", { class: "text-md font-semibold" }, AUX_PANE_TITLE),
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
            h(
              "button",
              {
                type: "button",
                class: BUTTON,
                // Not `disabled`, which would drop keyboard focus while sending.
                "aria-disabled": options.sending ? "true" : "false",
                "data-focus": "show-subagents",
                "aria-describedby": "show-subagents-note",
                onClick: () => options.sending || callbacks.onShowSubagents?.(),
              },
              "Ask agent in chat",
            ),
          )
        : null,
      banner(callbacks, options),
    ),
    brand(options.marks, callbacks),
  ];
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
        { class: "flex min-h-dvh flex-col justify-between" },
        unscopedPane(callbacks, options),
      ),
      root,
    );
    return;
  }

  const drilledIn = options.drilledIn ?? false;
  // The host's errors go where a narrow pane is looking.
  const detailBanner = drilledIn ? banner(callbacks, options) : null;
  let pane: ComponentChildren;
  if (selectedDetail) {
    pane = turnView("h2", selectedDetail, callbacks, options, {
      banner: detailBanner,
      outline: turnOutline(selectedDetail, callbacks, options),
    });
  } else {
    let message = "Select a session to inspect live tools, diffs, and transcript";
    if (options.selectedSessionID) {
      message = options.bannerError ? "Could not load this session." : "Loading session…";
    }
    pane = [detailBanner, fallbackText(EMPTY, message)];
  }

  render(
    h(
      "div",
      { class: "@container" },
      h(
        "div",
        // The floor lets an auto-sized inline frame grow: 100dvh alone reports its current height.
        { class: "flex min-h-dvh flex-col @split:h-dvh @split:min-h-128 @split:overflow-hidden" },
        h(
          "div",
          {
            class:
              "grid min-w-0 grow grid-cols-1 @split:min-h-0 @split:grid-cols-[14.5rem_minmax(0,1fr)] @split:grid-rows-[minmax(0,1fr)] @4xl:grid-cols-[16rem_minmax(0,1fr)]",
          },
          h(
            "div",
            {
              class: `flex min-w-0 flex-col border-line-primary @split:min-h-0 @split:border-r ${drilledIn ? "@max-split:hidden" : ""}`,
              "data-view": "list",
            },
            h(
              "header",
              { class: "flex items-center justify-between gap-2 p-3" },
              h("h1", { class: "min-w-0 truncate text-md font-semibold" }, AUX_PANE_TITLE),
              overflowMenu("list", [
                options.canReconnect ? null : pauseItem("list", options.paused ?? false, callbacks),
              ]),
            ),
            drilledIn ? null : h("div", { class: "px-3" }, banner(callbacks, options)),
            h(
              "nav",
              // The padding keeps focus outlines inside the box that clips them.
              {
                class: "min-h-0 p-3 @split:overflow-y-auto @split:overscroll-contain",
                "aria-label": "Subagent sessions",
              },
              sessionGroups(rail, callbacks, options),
            ),
          ),
          h(
            "div",
            {
              // `overflow-x-clip` keeps `overflow-y: visible` below `@split` so narrow panes scroll
              // the document cleanly and keep the sticky `‹ Sessions` bar pinned to the viewport.
              class: `min-w-0 overflow-x-clip @split:min-h-0 @split:overflow-y-auto @split:overscroll-contain ${drilledIn ? "" : "@max-split:hidden"}`,
              "data-view": "detail",
              "data-scroller": "",
            },
            backBar(rail, callbacks, options, selectedDetail === null),
            h("div", { class: "p-4" }, pane),
          ),
        ),
        brand(options.marks, callbacks),
      ),
    ),
    root,
  );
}

/** Removes the view, so that its components run their cleanups. */
export function unmount(root: HTMLElement): void {
  render(null, root);
}

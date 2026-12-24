// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, h } from "preact";
import { useState } from "preact/hooks";
import type { FileDiffView, StatusDetailOutput } from "../shared/schema.js";
import { DiffView } from "./diff.js";
import {
  BUTTON,
  GHOST_BUTTON,
  NOTE,
  pathLabel,
  type RenderCallbacks,
  separator,
  TRIANGLE_SUMMARY,
} from "./elements.js";
import { validateFileUri, workspaceRelative } from "./helpers.js";

export interface ChangesOptions {
  /** Updates halted for good, so only the reader can restart them. */
  readonly canReconnect?: boolean;
  /** The reader chose to load the turn without its changed files. */
  readonly diffsSkipped?: boolean;
  /** A Retry diff read is out, so another press would only restart it. */
  readonly retryingDiff?: boolean | undefined;
  /** Whether the changed-files disclosure starts expanded (true in side pane, false inline). */
  readonly defaultOpen?: boolean;
  /** Boxed card in the side pane; flush bottom disclosure row in an inline card. */
  readonly variant?: "boxed" | "row";
}

/** What a failed diff read leaves: the files of an earlier read of the turn, or none. */
export function diffFailedNote({ diffs }: StatusDetailOutput): string {
  return diffs.length > 0
    ? "Diff summary may be out of date (latest read failed)."
    : "Diff summary unavailable.";
}

function counts(additions: number, deletions: number): ComponentChild {
  return h(
    "span",
    { class: "flex shrink-0 gap-2 text-xs tabular-nums" },
    h("span", { class: "text-fg-success" }, `+${additions}`),
    separator(),
    h("span", { class: "text-fg-danger" }, `−${deletions}`),
  );
}

/** One changed file: a disclosure for its diff, and beside it the button that opens it. */
function FileRow(props: {
  readonly diff: FileDiffView;
  readonly panelID: string;
  readonly workspaceUri: string | undefined;
  readonly callbacks: RenderCallbacks;
}): ComponentChild {
  const { diff, panelID, workspaceUri, callbacks } = props;
  const [open, setOpen] = useState(false);
  // A file opens only through a URI the server vouched for.
  const uri = validateFileUri(diff.fileUri, workspaceUri);
  return h(
    "li",
    { class: "min-w-0 border-t border-line-subtle" },
    h(
      "div",
      { class: "flex min-w-0 items-center gap-3 px-3 py-2" },
      h(
        "button",
        {
          type: "button",
          class:
            "flex min-h-7 min-w-0 grow items-center gap-2 rounded-sm px-1 text-left hover:bg-bg-secondary",
          "aria-expanded": open ? "true" : "false",
          "aria-controls": panelID,
          "data-focus": `file:${diff.file}`,
          onClick: () => setOpen(!open),
        },
        h("span", { class: "text-fg-secondary", "aria-hidden": "true" }, open ? "▾" : "▸"),
        h(
          "span",
          { class: "w-3 shrink-0 text-xs font-semibold", title: diff.status },
          h("span", { "aria-hidden": "true" }, diff.status.charAt(0).toUpperCase()),
          h("span", { class: "sr-only" }, `${diff.status}: `),
        ),
        pathLabel(workspaceRelative(diff.file, workspaceUri)),
        separator(),
        h("span", { class: "ml-auto" }, counts(diff.additions, diff.deletions)),
      ),
      uri === null
        ? null
        : h(
            "button",
            {
              type: "button",
              class: GHOST_BUTTON,
              "aria-label": `Open ${diff.file}`,
              "data-focus": `open:${diff.file}`,
              onClick: () => callbacks.onOpenFile?.(uri),
            },
            "Open",
          ),
    ),
    h(
      "div",
      { id: panelID, class: "min-w-0 px-3 pb-3", hidden: !open },
      open ? h(DiffView, { patch: diff.patch }) : null,
      open && diff.clipped ? h("p", { class: NOTE }, "Patch clipped.") : null,
    ),
  );
}

/** The one place that shows what a turn changed. */
export function changesTray(
  detail: StatusDetailOutput,
  callbacks: RenderCallbacks,
  options: ChangesOptions,
): ComponentChild {
  const { diffs, omittedDiffCount = 0, diffFailed, messageID, workspaceUri } = detail;
  if (diffs.length === 0 && !omittedDiffCount && !diffFailed && !options.diffsSkipped) return null;
  const row = options.variant === "row";
  const defaultOpen = options.defaultOpen ?? !row;
  const total = diffs.length + omittedDiffCount;
  const sum = (side: "additions" | "deletions") =>
    diffs.reduce((count, diff) => count + diff[side], 0);
  const notePad = row ? "w-full border-t border-line-subtle px-4 py-2" : "";
  return h(
    "section",
    {
      key: "changes",
      class: row ? "flex min-w-0 flex-col" : "flex min-w-0 flex-col items-start gap-1",
      "aria-label": "Changes",
    },
    diffs.length > 0
      ? h(
          "details",
          {
            key: `tray:${messageID}`,
            class: row
              ? "group w-full min-w-0 border-t border-line-subtle"
              : "group w-full min-w-0 rounded-md border border-line-primary",
            open: defaultOpen,
          },
          h(
            "summary",
            {
              class: row
                ? `${TRIANGLE_SUMMARY} px-4 py-2 text-xs font-medium text-fg-secondary hover:text-fg-primary`
                : `${TRIANGLE_SUMMARY} px-3 py-2`,
              "data-focus": "changes",
            },
            h(
              "span",
              { class: row ? "text-xs font-medium" : "text-sm font-medium" },
              `${total} file${total === 1 ? "" : "s"} changed`,
            ),
            separator(),
            h("span", { class: "ml-auto" }, counts(sum("additions"), sum("deletions"))),
          ),
          h(
            "ul",
            { class: "min-w-0", "aria-label": "Modified files" },
            diffs.map((diff, index) =>
              h(FileRow, {
                key: diff.file,
                diff,
                panelID: `diff-${messageID}-${index}`,
                workspaceUri,
                callbacks,
              }),
            ),
          ),
        )
      : null,
    omittedDiffCount
      ? h(
          "p",
          { key: "omitted", class: `${NOTE} ${notePad}`.trim() },
          `Changed files not shown: ${omittedDiffCount}`,
        )
      : null,
    diffFailed
      ? h(
          "div",
          {
            key: "failed",
            class: `flex flex-wrap items-center gap-2 ${notePad}`.trim(),
          },
          h("p", { class: NOTE }, diffFailedNote(detail)),
          // Halted updates offer Reconnect instead.
          callbacks.onRetryDiff && !options.canReconnect
            ? h(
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
              )
            : null,
        )
      : null,
    options.diffsSkipped
      ? h(
          "p",
          { key: "skipped", class: `${NOTE} ${notePad}`.trim() },
          "Changed files were left out to fit the size limit.",
        )
      : null,
  );
}

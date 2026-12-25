// SPDX-License-Identifier: MPL-2.0
import { type ComponentChild, h } from "preact";
import { useMemo, useState } from "preact/hooks";
import { codeBlock, GHOST_BUTTON, NOTE } from "./elements.js";

/** Rows drawn before the rest of a diff folds behind a button. */
export const DIFF_FOLD_ROWS = 200;

export type DiffRow =
  | { readonly kind: "hunk" | "note"; readonly text: string }
  | {
      readonly kind: "add" | "del" | "context";
      readonly oldLine: number | null;
      readonly newLine: number | null;
      readonly text: string;
    };

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * The rows of a unified diff's hunks; empty when it has none. The line counts of each hunk header
 * say where the hunk ends, so a removed `-- comment` line is never read as a `---` file header.
 */
export function parseDiff(patch: string): readonly DiffRow[] {
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const rows: DiffRow[] = [];
  let oldLine = 0;
  let newLine = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of lines) {
    if (line.startsWith("\\") && rows.length > 0) {
      rows.push({ kind: "note", text: line.slice(1).trim() });
      continue;
    }
    if (oldLeft > 0 || newLeft > 0) {
      // Some tools strip the space of an empty context line.
      const mark = line[0] ?? " ";
      const text = line.slice(1);
      if (mark === "+" && newLeft > 0) {
        rows.push({ kind: "add", oldLine: null, newLine, text });
        newLine += 1;
        newLeft -= 1;
        continue;
      }
      if (mark === "-" && oldLeft > 0) {
        rows.push({ kind: "del", oldLine, newLine: null, text });
        oldLine += 1;
        oldLeft -= 1;
        continue;
      }
      if (mark === " " && oldLeft > 0 && newLeft > 0) {
        rows.push({ kind: "context", oldLine, newLine, text });
        oldLine += 1;
        newLine += 1;
        oldLeft -= 1;
        newLeft -= 1;
        continue;
      }
      // The counts were wrong, as in a clipped patch: read the line as a header again.
      oldLeft = 0;
      newLeft = 0;
    }
    const header = HUNK.exec(line);
    if (!header) continue;
    oldLine = Number(header[1]);
    oldLeft = Number(header[2] ?? 1);
    newLine = Number(header[3]);
    newLeft = Number(header[4] ?? 1);
    rows.push({ kind: "hunk", text: line });
  }
  return rows;
}

const ROW = {
  add: { tag: "ins", class: "bg-diff-add-bg", gutter: "+" },
  del: { tag: "del", class: "bg-diff-del-bg", gutter: "−" },
  context: { tag: "div", class: "", gutter: " " },
} as const;

const LINE_NUMBER = "pr-1.5 text-right text-fg-secondary tabular-nums select-none";

function diffRow(row: DiffRow, index: number): ComponentChild {
  if (!("oldLine" in row)) {
    const tone = row.kind === "hunk" ? "bg-diff-hunk-bg" : "";
    return h(
      "div",
      { key: index, class: `px-2 whitespace-pre text-fg-secondary ${tone}` },
      row.text,
    );
  }
  const { tag, class: tone, gutter } = ROW[row.kind];
  return h(
    tag,
    { key: index, class: `grid grid-cols-[2.25rem_2.25rem_1.25rem_1fr] no-underline ${tone}` },
    h("span", { class: LINE_NUMBER }, row.oldLine),
    h("span", { class: LINE_NUMBER }, row.newLine),
    h("span", { class: "text-center select-none", "data-gutter": "" }, gutter),
    h("span", { class: "pr-3 whitespace-pre" }, row.text),
  );
}

/** What to show for a patch without hunks. */
function withoutHunks(patch: string): ComponentChild {
  if (patch.trim() === "") return h("p", { class: NOTE }, "No line diff to show.");
  if (/^(?:Binary files |GIT binary patch|rename (?:from|to) )/m.test(patch)) {
    return h("p", { class: NOTE }, "Binary or rename-only change; there is no line diff.");
  }
  return codeBlock(patch);
}

/** A unified diff with line numbers. It scrolls sideways only; the pane scrolls it down. */
export function DiffView({ patch }: { readonly patch: string }): ComponentChild {
  const [unfolded, setUnfolded] = useState(false);
  const rows = useMemo(() => parseDiff(patch), [patch]);
  if (rows.length === 0) return withoutHunks(patch);
  const folded = rows.length - DIFF_FOLD_ROWS;
  return h(
    "div",
    { class: "flex min-w-0 flex-col items-start gap-1" },
    h(
      "div",
      {
        class: "w-full overflow-x-auto rounded-sm bg-bg-secondary font-mono text-xs",
        "data-diff": "",
      },
      h(
        "div",
        { class: "w-max min-w-full" },
        (unfolded || folded <= 0 ? rows : rows.slice(0, DIFF_FOLD_ROWS)).map(diffRow),
      ),
    ),
    folded > 0
      ? h(
          "button",
          {
            type: "button",
            class: GHOST_BUTTON,
            "aria-expanded": unfolded ? "true" : "false",
            onClick: () => setUnfolded(!unfolded),
          },
          unfolded ? "Show fewer lines" : `Show ${folded} more lines`,
        )
      : null,
  );
}

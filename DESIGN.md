# Design System

UI design rules for OpenSubagents for Antigravity (`src/ui/`). The inline chat card and the
side pane share one token system and component set, with distinct layouts for their roles:

- **Inline chat card (`start`):** Identify, monitor, and read the result at a glance inside a
  multi-card conversation feed.
- **Side pane (`status`):** Inspect full session history, tool traces, diffs, and live telemetry.

## 1. Visual language and host integration

- **Match Antigravity Desktop and OpenCode v2.** Inherit all colors, radii, typography, and font
  weights from SEP-1865 host CSS variables mapped in `src/ui/styles.css`.
- **Two surfaces, two text tones.** Use `bg-bg-primary` for the canvas and `bg-bg-secondary` for
  raised containers. Raised containers include the inline card header band, side-pane dashboard,
  prompts, code and diff blocks, and the active rail row. Use `text-fg-primary` and
  `text-fg-secondary` only.
- **Host owns the outer frame.** Inline cards (`ui://opencode/card.html`) set `prefersBorder: true`
  and `com.google.antigravity/ui` `scrollable: false`, and never draw a second outer border. The
  side pane (`ui://opencode/pane.html`) sets `prefersBorder: false` and fills its container.
- **WCAG 2.2 AA floor (AAA contrast and focus targets).** Every interactive outline and indicator
  bar uses `--color-line-control` or a high-contrast semantic foreground token. That `color-mix`
  token keeps at least 3:1 contrast on any light or dark host. Interactive controls meet the 24px
  AA floor at 28px (`min-h-7`). Support reduced motion, increased contrast, and forced colors
  (bordered panels and header dividers when backgrounds drop).
- **Brand rules.** Follow <https://opencode.ai/brand>. Render the `OpenCode × Sealambda` lockup
  once in the side-pane footer only, never on inline chat cards. Write `OpenCode` in prose.

## 2. Spatial rhythm and safe zones (`4px` scale)

Every margin, padding, and gap uses the `4px` spacing scale (Tailwind steps 1 through 5, from 4 to
20 pixels). Never pack controls flush against borders or sibling cards.

Micro vertical rhythm can use half-steps of `2px` (Tailwind `0.5`, `1.5`, and `2.5`). Status glyphs
sit in a slot `12px` wide (`w-3`), so the labels beside them line up.

| Element                                    | Spacing rule                               |
| :----------------------------------------- | :----------------------------------------- |
| Side-pane detail canvas                    | `p-4` (`16px`)                             |
| Inline card header band                    | `px-4 py-3` (`16px` × `12px`), `border-b`  |
| Inline card body                           | `p-4` (`16px`), `gap-3` (`12px`)           |
| Inline card bottom disclosure rows         | `px-4 py-2` (`16px` × `8px`), `min-h-8`    |
| Side-pane rail header and navigation list  | `p-3` (`12px`)                             |
| Major structural bands                     | `gap-4` (`16px`)                           |
| Sibling session cards in the rail          | `gap-2` (`8px`) minimum; never `gap-0.5`   |
| Session card internal padding              | `px-3 py-2.5` (`12px` × `10px`)            |
| Raised panels (dashboard, prompts, alerts) | `px-4 py-3` (`16px` × `12px`)              |
| Changed-file rows and interactive rows     | `px-3 py-2` (`12px` × `8px`) safe zone     |
| Tool trace rows                            | `px-2 py-1.5` (`8px` × `6px`)              |
| Minimum interactive target height          | `min-h-7` (`28px`, above the `24px` floor) |

Controls inside bordered rows (such as `Open` beside a changed file) need at least `8px` of
vertical breathing room inside the row. They must never touch a row divider.

## 3. Control hierarchy (no pill or box spam)

Do not wrap every control in a bordered box or pill. Reserve visual borders for high-stakes
actions so the reader sees content and state first.

- **Ghost (unframed default):** Omit resting borders and pill fills. Show a subtle
  `hover:bg-bg-secondary` tint on hover and a `2px` `:focus-visible` ring on keyboard focus. Use
  this style for secondary, inline, icon, disclosure, and row actions. Examples include Show full
  prompt, Withdraw, Open, Copy, overflow menus, and back navigation.
- **Framed destructive:** Reserve red borders and soft danger fills for `Stop` alone.
- **Framed recovery:** Use outlined recovery buttons only when the user must intervene. Examples
  include Reconnect, Load without diffs, Retry diff, Load full output, and Ask agent in chat.
- **Floating overlay (side pane only):** Render Jump to latest only in the side pane when scrolled
  above the end of the transcript. Never render Jump to latest or sticky overlays inside inline
  chat cards.
- **Status indicators:** Pair an `8px` geometric glyph with a plain status label (Running,
  Retrying, Needs input, Done, Failed, Stopped). Never wrap status words, model names, or tool
  states in colored pills.

## 4. Forbidden punctuation separators (`·` and `—`)

Never use middle dots (`·`, U+00B7) or em-dashes (`—`, U+2014) to glue unrelated data fields
together in the UI. Screen readers flatten delimited strings into awkward run-on announcements,
and visual scanning breaks down.

Express relationships through **layout, structure, alignment, typography, and semantics**:

- Present key-value telemetry in `<dl>` grids with `<dt>` micro-labels and `<dd>` tabular values.
- Lay out session list rows in two lines. Put title on the left and relative time on the right on
  line 1. Put state and model on the left and workspace on the right on line 2.
- Present grouped tool steps as a step count (`4 steps`) followed by a comma-separated breakdown
  (`3 read, 1 grep`) and right-aligned duration.
- Present HTTP status codes and error messages as separate elements (`HTTP 429` label followed by
  the message text), never joined with an em-dash.
- A rail row has one truncated line for its error, so it can show `HTTP 429: message` there. The
  full alert in the detail view keeps the status and the message as separate elements.

`tests/ui.test.ts` enforces this rule by asserting that rendered UI text contains zero `·` and
zero `—` separators.

## 5. Information hierarchy by surface

### Inline chat card (`start`)

Keep inline cards compact (roughly 300–320px running, 340–400px finished before expansion) so
stacked parallel cards stay scannable in the conversation feed:

1. **Tinted header band:** Place a two-line clamped session title (`h1`) on `bg-bg-secondary` with
   a bottom border. Keep right-aligned actions compact: Stop while active, Copy once settled, and
   the overflow menu (`⋯`) always anchored last. Below the title, render one compact status `<dl>`
   with state, model and effort, elapsed time, total tokens, and reported cost. The loading
   placeholder reuses the same header band and `<article>` root so load never causes a remount or
   layout jump.
2. **Body:** Abnormal alerts (retrying, failure, pending permissions or forms) stay expanded above
   the preview. While running, show a stable 3-row live activity tail. Once finished, show the
   final answer clamped to 8 lines with an unframed Show full result toggle.
3. **Collapsed bottom disclosure rows (`border-t`):** Expand full **Activity** (replacing the
   3-row tail inline) and **N files changed** (collapsed by default). Include **Prompt & usage**
   with the full prompt (labelled **Prompt**), Session total grid, Session ID, and Workspace.

### Side pane (`status`, top-first control dashboard)

Place the most consulted controls and telemetry at the top of the side-pane inspector:

1. **Header and actions:** Show the sanitized session title (`h2`), status glyph with label, and
   right-aligned actions (`Copy`, `Stop` when active, and overflow menu `⋯` always last).
2. **Live subagent status dashboard:** Render a raised `<section aria-label="Subagent status">`
   directly below the header that updates live as data arrives. Display Provider, Model, Effort,
   Elapsed, Tokens, and reported Cost in a `<dl>`. Pair them with a Usage & session disclosure
   covering Input, Output, Reasoning, Cache read, Cache write, Cost, Session, and Workspace.
3. **Abnormal alerts (conditional):** Retrying countdown and error, failure error, or pending
   permissions and forms, marked with a `3px` high-contrast left bar.
4. **Earlier turns (multi-turn):** Collapsible outline for loading historical turns.
5. **Prompt (`Prompt`):** Raised block with a `3px` left bar, clamped after 4 lines with an
   unframed Show full prompt toggle.
6. **Chronological stream:** Quiet tool rows (collapsing three or more completed read-only steps),
   unboxed Markdown prose, and queued follow-ups at the tail. Auto-follow and Jump to latest track
   the bottom of the transcript, stopping before changed files.
7. **Changed files (`N files changed`):** Expanded collapsible tray below prose. Each file row uses
   an APG disclosure button that unfolds a line-numbered unified diff, paired with a sibling ghost
   `Open` button.

## 6. Responsive layout (`@container`) and scroll ownership

- Scope responsiveness to the component container (`@container` with `--container-split: 40rem` or
  `640px`), never viewport `sm:` breakpoints.
- **Inline cards:** Never scroll internally, never use `position: sticky`, and never set
  `overscroll-behavior: none` on the document so wheel scrolling always chains cleanly to the
  conversation. Expandable disclosures grow the card directly in the chat flow.
- **Side pane below `40rem`:** Show one view at a time with master-to-detail drill-in. Provide a
  sticky unframed `‹ Sessions` back bar that restores focus to the selected row on return. Keep
  `min-h-dvh` so the side-pane brand footer stays anchored at the bottom.
- **Side pane at `40rem` and above:** Render a full-height two-column split (`14.5rem` rail
  widening to `16rem` at `@4xl:`). Give each pane its own vertical scroll column with
  `overscroll-behavior: none` scoped to `data-surface="side_pane"` and no nested scroll traps.

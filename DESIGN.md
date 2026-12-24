# Design System

UI design rules for OpenSubagents for Antigravity (`src/ui/`). Every inline chat card and
side-pane view follows these rules without exception.

## 1. Visual language and host integration

- **Match Antigravity Desktop and OpenCode v2.** Inherit all colors, radii, typography, and font
  weights from SEP-1865 host CSS variables mapped in `src/ui/styles.css`.
- **Two surfaces, two text tones.** Use `bg-bg-primary` for the canvas and `bg-bg-secondary` for
  raised containers (status dashboard, prompts, code and diff blocks, and the active rail row).
  Use `text-fg-primary` and `text-fg-secondary` only.
- **WCAG 2.2 AA floor (AAA target).** Every interactive outline and indicator bar uses
  `--color-line-control` or a high-contrast semantic foreground token. That variable uses
  `color-mix` to preserve at least 3:1 contrast on any light or dark host. Support reduced motion,
  increased contrast, and forced colors.
- **Brand rules.** Follow <https://opencode.ai/brand>. Render the `OpenCode × Sealambda` lockup
  once in the side-pane footer only, never on inline chat cards. Write `OpenCode` in prose.

## 2. Spatial rhythm and safe zones (`4px` scale)

Every margin, padding, and gap uses the `4px` spacing scale (Tailwind steps 1 through 5, from 4 to
20 pixels). Never pack controls flush against borders or sibling cards.

Micro vertical rhythm can use half-steps of `2px` (Tailwind `0.5`, `1.5`, and `2.5`). Status glyphs
sit in a slot `12px` wide (`w-3`), so the labels beside them line up.

| Element                                    | Spacing rule                               |
| :----------------------------------------- | :----------------------------------------- |
| Outer view canvas (inline card, detail)    | `p-4` (`16px`)                             |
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
- **Floating overlay:** Use an elevated button for Jump to latest only when scrolled above live
  output.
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

## 5. Information hierarchy (top-first control dashboard)

Place the most consulted controls and telemetry at the top. Users must never scroll past a long
trace to inspect provider, model, effort, live token and cost usage, or session identity:

1. **Header and actions:** Show the sanitized session title, status glyph with label, and
   right-aligned actions. Put Copy, the overflow menu (Pause updates, Raw markdown), and Stop (when
   active) on the right.
2. **Live subagent status dashboard:** Render a raised `<section aria-label="Subagent status">`
   directly below the header that updates live as data arrives. Display structured `<dl>` metrics
   (Provider, Model, Effort, Elapsed, Tokens, and Cost when reported). Pair them with an inline
   Usage & session disclosure. Expanding it reveals the live Session total grid (Input, Output,
   Reasoning, Cache read, Cache write, Cost, Session, and Workspace) at the top.
3. **Abnormal alerts (conditional):** Retrying countdown and error, failure error, or pending
   permissions and forms, marked with a `3px` high-contrast left bar.
4. **Earlier turns (side pane, multi-turn):** Collapsible outline for loading historical turns.
5. **Prompt (`You`):** Raised block with a `3px` left bar, clamped after 4 lines with an unframed
   Show full prompt toggle.
6. **Chronological stream:** Quiet tool rows (collapsing three or more completed read-only steps),
   unboxed Markdown prose, and queued follow-ups at the tail.
7. **Changed files (`N files changed`):** One collapsible tray below prose. Each file row uses an
   APG disclosure button that unfolds a line-numbered unified diff, paired with a sibling ghost
   `Open` button.

## 6. Responsive layout (`@container`)

- Scope responsiveness to the component container (`@container` with `--container-split: 40rem` or
  `640px`), never viewport `sm:` breakpoints.
- **Below `40rem`:** Show one view at a time with master-to-detail drill-in. Provide a sticky
  unframed `‹ Sessions` back bar that restores focus to the selected row on return. Keep
  `min-h-dvh` so the side-pane brand footer stays anchored at the bottom.
- **At `40rem` and above:** Render a full-height two-column split (`14.5rem` rail widening to
  `16rem` at `@4xl:`). Give each pane its own vertical scroll column with no nested scroll traps.

<p align="center">
  <img alt="OpenSubagents for Antigravity" src="assets/logo.svg" width="80" height="80">
</p>

<h1 align="center">OpenSubagents for Antigravity</h1>

<p align="center">by <a href="https://www.sealambda.com/">Sealambda</a></p>

<p align="center">
  <strong>Delegate coding, review, and research from Antigravity to OpenCode v2 subagents on any model you are signed in to, with live traces, diffs, and background wakeup.</strong><br>
  No extra daemon, no app-only tools, no <code>innerHTML</code>.
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MPL-2.0" src="https://img.shields.io/badge/license-MPL--2.0-blue" height="20"></a>
  <a href="https://github.com/sealambda/opensubagents-antigravity/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/sealambda/opensubagents-antigravity/actions/workflows/ci.yml/badge.svg?branch=main" height="20"></a>
  <a href="https://opencode.ai"><picture><source media="(prefers-color-scheme: dark)" srcset="https://opencode.ai/brand/badges/opencode-works-with-a-dark-20.svg"><source media="(prefers-color-scheme: light)" srcset="https://opencode.ai/brand/badges/opencode-works-with-a-light-20.svg"><img alt="Works with OpenCode" src="https://opencode.ai/brand/badges/opencode-works-with-a-light-20.svg" height="20"></picture></a>
</p>

<p align="center">
  <a href="#quickstart">Quickstart</a> ·
  <a href="#architecture">Architecture</a> ·
  <a href="#tools">Tools</a> ·
  <a href="CONTRIBUTING.md">Contributing</a> ·
  <a href="SECURITY.md">Security</a>
</p>

## Status

> [!NOTE]
> Version `1.0.0`. Built for [Antigravity](https://antigravity.google) Desktop `2.34+` or
> the `agy` CLI, and [OpenCode](https://opencode.ai) `2.6.6+`, on Node.js 26 LTS. An independent
> Sealambda integration, not affiliated with or endorsed by Google LLC or Anomaly Innovations, Inc.

## What it guarantees

- **Nothing extra to run.** The plugin uses OpenCode's shared local service, so every subagent session
  also shows up in OpenCode's TUI.
- **You keep the approvals.** The model and the UI get the same four tools. None of them can approve a
  permission or answer a form: you do that in OpenCode.
- **It stays with its own sessions.** By default the tools refuse sessions the plugin did not create,
  and each Antigravity conversation lists only its own.
- **Model output stays inert.** Replies render as Markdown without `innerHTML`, and a file link opens
  only if the file really is inside the workspace.
- **Results fit the host.** Every tool result stays below the 1 MiB Antigravity cap, and clipped tool
  output loads on demand.
- **Stalled retries do not stay hidden.** When a provider quota, rate limit, or authentication error
  stalls a turn, `wait` returns early so the agent can switch models, keep waiting, or tell you.

## Architecture

```mermaid
flowchart LR
    AG["Antigravity Desktop<br/>or agy CLI"] -- "MCP over stdio" --> SRV["dist/server.mjs<br/>(stateless MCP server)"]
    APP["dist/app.html<br/>(card and side pane)"] <-- "MCP Apps" --> AG
    SRV -- "HTTP + SSE" --> OC["OpenCode v2 shared service<br/>(sessions, models, permissions)"]
```

| Path               | Role                                                                                   |
| :----------------- | :------------------------------------------------------------------------------------- |
| `src/server/`      | Effect MCP server: the four tools and the OpenCode gateway                             |
| `src/ui/`          | Preact MCP App, styled with the host's theme variables                                 |
| `src/shared/`      | Wire schemas (defined once), service contracts, and constants                          |
| `skills/delegate/` | [The delegation protocol](skills/delegate/SKILL.md) for the agent                      |
| `assets/`          | Vector source of truth ([`assets/logo.svg`](assets/logo.svg)) and partner lockup marks |
| `scripts/`         | Plugin staging, release checks, icon raster export, and the packaged-server test       |
| `tests/`           | Server, gateway, and UI tests that run without network access                          |

## Quickstart

You need [OpenCode](https://opencode.ai) `2.6.6` or newer signed in to at least one provider
(`opencode auth login`), and Antigravity Desktop `2.34.0` or newer, or the `agy` CLI. At run time,
Antigravity falls back to its bundled Node.js when `"command": "node"` is configured.

### From a GitHub Release archive

Releases are published from `v*` tags on the
[Releases page](https://github.com/sealambda/opensubagents-antigravity/releases). If none is listed yet,
install from source. Download `opensubagents-antigravity-v1.0.0.tar.gz` and its `.sha256` file, then
verify, extract, and install:

```sh
(
  shasum -a 256 -c opensubagents-antigravity-v1.0.0.tar.gz.sha256 &&
    plugin_dir=$(mktemp -d) &&
    trap 'rm -rf "$plugin_dir"' EXIT &&
    tar -xzf opensubagents-antigravity-v1.0.0.tar.gz -C "$plugin_dir" &&
    agy plugin validate --strict "$plugin_dir" &&
    agy plugin install "$plugin_dir"
)
```

A failed step stops the chain, and the temporary directory is removed when the subshell exits.

### From source

Building also needs Node.js 26 LTS and [pnpm](https://pnpm.io/installation) 12.

```sh
git clone https://github.com/sealambda/opensubagents-antigravity.git
cd opensubagents-antigravity
pnpm install --frozen-lockfile && pnpm run build && pnpm run stage
agy plugin validate --strict dist-plugin && agy plugin install dist-plugin
```

Then ask Antigravity, for example: _"Delegate a read-only architecture review of this project to
OpenCode."_ To uninstall, run `agy plugin uninstall opensubagents`.

## Tools

| Tool     | Key inputs (`?` = optional)                                                                                | Key outputs                                                                                                                        |
| -------- | ---------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `start`  | `prompt`, `directory` (abs path), `title?`, `model?`, `agent?` (`general`), `sessionID?`, `clientTurnID?`  | `sessionID`, `messageID`, `state`, `queued?`, `model`, `directory`, `startedAt`                                                    |
| `status` | `sessionID?`, `messageID?`, `toolID?`, `afterVersion?`, `waitMs?`, `includeDiff?`, `maxBytes?`             | `mode: "list"` without `sessionID`, `"detail"` with it (including `parts`, `turns?`, `retry?`), `"tool"` with `toolID`             |
| `wait`   | `sessionID`, `messageID?`, `timeoutSeconds?` (default `3000`, max `3500`), `includeDiff?`, `afterRetryAt?` | `state`, `queued`, `timedOut`, `text`, `tools`, `diffs`, `pendingPermissions`, `pendingForms`, `tokens`, `cost`, `retry?`, `error` |
| `cancel` | `sessionID`, `messageID`, `expectedTurnToken?`                                                             | `sessionID`, `messageID`, `outcome` (see below), `state`                                                                           |

`src/shared/schema.ts` defines every wire schema once. The rest of this section is reference
for edge cases.

### Turn lifecycle and idempotency

- A new turn starts as `running`. A queued turn reports `running` while it waits, or `needs_input`
  if the turn ahead of it is blocked.
- If the session fails or is interrupted and leaves a prompt in the queue, `status` and `wait` report
  `failed` or `interrupted` with `queued: true`, and `cancel` removes it.
- A `clientTurnID` is idempotent while OpenCode holds its prompt, in the queue or in the session's
  history. Repeating it sends nothing: it returns the turn's current `state`, original `startedAt`,
  and the `directory` it ran in. A changed prompt fails with `PromptMismatchError`.
- A repeat works even if the session has since moved, a move is waiting, or there is no default model
  any more. The `directory` you pass must still exist.
- Cancelling a queued prompt deletes it, so reusing its ID is a new submission, with the usual
  directory checks.
- With a `clientTurnID`, `start` reads the turn back and can report `queued: true` or `needs_input`.
  If that read fails or takes more than 2 s, `start` fails and names the turn to check with `status`.
  OpenCode has already accepted the prompt.
- A detail result from `status` includes user prompts as `user` parts and marks waiting follow-ups
  as `queued`. It also outlines the session's turns in `turns`. `wait` never echoes user prompts in
  `text`.

### Provider retries

A turn reports `retrying` while OpenCode waits to retry a failed provider request, such as a quota
or rate limit. `wait` returns early with that state and a `retry` summary when the next attempt is
60 s or more away. It also returns early on attempt 3 or higher, or on HTTP status 401, 402, or 403.
The agent can then:

- Cancel the turn and start a new session on another `model`, which suits quota and authentication
  errors.
- Call `wait` again with `afterRetryAt` set to `retry.at` to wait past that retry.
- Tell you what blocks the turn.

A follow-up queued behind a retrying turn also reports `retrying`, so `wait` wakes early. You can
withdraw that follow-up from the UI.

### Cancelling a turn

A turn that is still queued is just removed from the queue: the running turn and other queued prompts
are left alone. Otherwise the session is interrupted only if `messageID` is still the active turn.

| `outcome`             | Meaning                                                                                                       |
| :-------------------- | :------------------------------------------------------------------------------------------------------------ |
| `interrupted`         | The turn was stopped, or removed from the queue before it ran.                                                |
| `interrupt_requested` | OpenCode accepted the interrupt but has not recorded how the turn ended. Check `status` to see if it stopped. |
| `already_completed`   | The turn had already ended, and nothing has superseded it.                                                    |
| `stale_turn`          | The turn was superseded or replaced, so nothing was interrupted.                                              |

- **Superseded:** another prompt or execution was delivered after the turn, or a prompt still waiting
  in the inbox was sent at or after the same time. A waiting prompt sent earlier, for example one
  queued behind a steered one, does not count. A turn whose send time is unknown, such as one typed
  in the TUI, is superseded by every waiting prompt.
- **Synthetic messages:** OpenCode and its plugins add them, for example to continue after an output
  limit or to report a finished background shell. One added while the turn runs belongs to it, and
  `cancel` still stops it. One added after the turn ended starts a later execution, which supersedes
  the turn and stays out of its reply.
- **Reused IDs:** a `messageID` can be reused after its queued prompt is cancelled. A `status` result
  about one turn carries a `turnToken` that stays the same from queue to delivery. Pass it as
  `expectedTurnToken` to get `stale_turn` if a different prompt holds the ID by then. Without it,
  `cancel` still refuses a replacement that appears while it runs. A prompt sent outside this plugin
  cannot be told from a replacement with the same text.

### Results and budgets

- `status` and `wait` spend at most 5 s reading a turn's changed files, and a `wait` close to its own
  timeout allows less, down to 250 ms. A failed or slow read sets `diffFailed: true` and leaves
  `diffs` empty, which says nothing about the files. The rest of the result stands: call
  `status({ sessionID, messageID })` again, or check `git diff` in the session's directory.
- `maxBytes` bounds `detail` and `tool` payloads and is clamped to `4096..900000`.
- `waitMs` is capped at `4000`.
- `tokens` and `cost` are cumulative OpenCode session totals.
- The side pane also passes `watch`, `afterListVersion`, and `conversationID` to `status` and
  receives `mode: "watch"`.

### Upstream boundaries

OpenCode acts on whole sessions, which leaves two races with other clients such as the TUI:

- **Interrupts act on a whole session, not one turn.** `cancel` refuses when it sees that the turn is
  superseded, but that check and the interrupt are separate requests. A prompt sent between them can
  be stopped too.
- **Prompts go to a session, not a directory.** Right before sending, `start` checks the session's
  directory and refuses if a waiting move would take the session elsewhere. If an external client
  moves the session between that check and the submission, the prompt runs in the new directory.

## Antigravity Desktop vs. `agy` CLI

| Capability                     | Antigravity Desktop    | `agy` CLI                 |
| ------------------------------ | ---------------------- | ------------------------- |
| Delegate, follow up, cancel    | Yes                    | Yes                       |
| Background `wait` with wakeup  | Yes                    | Yes                       |
| Inline live card & side pane   | Yes                    | No (plain-text summaries) |
| Live TUI drill-down & approval | OpenCode TUI or web UI | `opencode --session <id>` |

In Desktop, inline chat cards (`start`) render as compact, host-framed previews that grow in the
conversation flow without internal scroll traps. Each card pairs a tinted status header with a
three-row live activity tail while running or a clamped answer once finished. Collapsed rows below
expand full activity, changed files, and prompt and usage details inline.

The **OpenSubagents** side pane (`status`) inspects full sessions and follows the conversation:

- **Prompts and follow-ups** are visible in the trace, including follow-ups still in the queue.
- **Quota and retry status** updates live, so a blocked turn does not look busy.
- **Changed files** appear under `N files changed`, with unified diffs that expand inline.
- **The layout adapts** to the pane width: a narrow pane drills into one session, and a wide one
  splits the session list and the detail.
- **Controls** include **Copy**, plus **Pause updates** and **Raw markdown** in the overflow menu.
  Live model, effort, token, cost, and session details stay in a status dashboard at the top.
- **Accessibility** follows WCAG 2.2 AA, with colors taken from the host theme.

The agent calls `status({})` once after dispatching, which keeps the persistent side pane open across
turns. A side pane you open yourself with `+` uses the Antigravity conversation metadata when the
host sends it. Without it, the pane lists no sessions. If the host accepts messages from the pane,
**Ask agent in chat** sends a message asking the agent for them.

## Diagnostics

The MCP server writes diagnostic events only to `stderr`, one NDJSON record per line, and reserves
`stdout` for MCP JSON-RPC. It creates no log files and keeps no log buffer of its own. The host
controls whether it captures or retains `stderr`.

To change the level, set `OPENSUBAGENTS_ANTIGRAVITY_LOG_LEVEL` to `error`, `warn`, `info` (default),
`debug`, or `none` in the server environment and restart the server. An invalid value falls back to
`info` with a warning. When debugging locally, you can set it in [`mcp_config.json`](mcp_config.json):

```json
"env": { "OPENSUBAGENTS_ANTIGRAVITY_LOG_LEVEL": "debug" }
```

The plugin's own events carry only allowlisted fields, such as hashed IDs, tool names, states,
counts, error tags, and `durationMs`. An ID appears as `ses_`, `msg_`, or `tool_` followed by the
first 12 hex digits of its SHA-256, so lines still correlate. The hash uses no salt: anyone who can
guess an ID can confirm it. The events exclude prompts, assistant prose, tool inputs and outputs,
diffs, paths, and credentials. Review any output before you share it. Messages from the runtime and
from dependencies are outside the plugin's control, including the `@modelcontextprotocol/ext-apps` debug
logs in the browser console of the UI iframe.

## Contributing

Contributions are welcome, including AI-assisted ones that say so. Read
[`CONTRIBUTING.md`](CONTRIBUTING.md) first; everyone who takes part follows the
[Code of Conduct](CODE_OF_CONDUCT.md).

## Security

**Subagents run as your OS user** under your OpenCode
[permission policy](https://opencode.ai/docs/permissions). Git worktrees isolate parallel edits, not
OS privileges. New sessions cannot start further subagents or ask questions.
`OPENCODE_ALLOW_UNMANAGED_SESSIONS=1` lets the tools act on sessions the plugin did not create.
Conversation scoping is not access control.

Report a vulnerability privately as [`SECURITY.md`](SECURITY.md) describes.

## License & Branding

First-party code is under the [Mozilla Public License 2.0](LICENSE).

- **Source repository:**
  [`REUSE.toml`](https://github.com/sealambda/opensubagents-antigravity/blob/main/REUSE.toml) and the
  SPDX headers record the copyright and license of every file, including the brand assets that
  MPL-2.0 does not cover. CI enforces this with `reuse lint`.
- **Staged plugin and release archive:** `THIRD_PARTY_NOTICES.txt` records the licenses of the
  bundled runtime dependencies and Tailwind CSS.
  [`scripts/stage-plugin.mjs`](https://github.com/sealambda/opensubagents-antigravity/blob/main/scripts/stage-plugin.mjs)
  generates it.

- **Brand assets and raster exports:** [`assets/logo.svg`](assets/logo.svg) is the single modifiable
  vector source of truth for the OpenSubagents icon (built with Sealambda Branded House V3 Palette A
  colors: Deep Oxblood `#2C0C10`, Warm Paper `#FAF8F6`, Inverse Pewter `#B5969A`, and Inverse Coral
  `#E85D65`). Run `pnpm run export:logo` to generate transparent PNGs (`128`–`1024 px`) and a
  flattened `1024 px` JPEG in `dist-assets/` without committing binary assets.

This project is an independent Sealambda integration and is not affiliated with, sponsored by, or
endorsed by Google LLC or Anomaly Innovations, Inc. Google Antigravity is a trademark of Google LLC.
The OpenSubagents icon and Sealambda marks are Sealambda brand assets (`LicenseRef-Sealambda-Brand`).
OpenCode and the OpenCode logo are trademarks of Anomaly Innovations, Inc., used in the in-app
`OpenCode × Sealambda` partner lockup and the README `Works with OpenCode` badge under the
[OpenCode brand guidelines](https://opencode.ai/brand).

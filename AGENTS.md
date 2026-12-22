# Agent and contributor guide

[`CONTRIBUTING.md`](CONTRIBUTING.md) covers commits, pull requests, AI disclosure, and licensing.
This page lists what a change must not break.

## Invariants

1. **Four tools** (`start`, `status`, `wait`, `cancel`) and zero app-only tools. The model and the UI
   share the same contracts.
2. **No permission approval.** Neither the model nor the UI can approve a permission or answer a form.
3. **Stateless server, no extra daemon.** State lives in OpenCode's shared service, reached with
   `Service.ensure()` without a version override.
4. **One schema.** Wire schemas are defined only in `src/shared/schema.ts`.
5. **SSE is a doorbell.** Events only wake a loop, which re-reads authoritative state.
6. **Managed sessions only.** Tools refuse sessions this plugin did not create unless
   `OPENCODE_ALLOW_UNMANAGED_SESSIONS=1` is set. New sessions deny `subagent` and `question`.
7. **Bounded results.** A serialized `CallToolResult` stays below the 1 MiB cap.
8. **Untrusted output stays inert.** No `innerHTML` or `dangerouslySetInnerHTML`. A `file://` link
   needs a `fs.realpath` inside the workspace.
9. **Lean UI bundle.** `dist/app.html` contains no Effect or Stylelint config.
10. **One version** in `package.json` and `plugin.json`.
11. **Accessible, host-themed UI.** WCAG 2.2 AA, with Tailwind CSS v4 mapped to SEP-1865 host
    variables.
12. **Brand rules.** Follow <https://opencode.ai/brand> and write `OpenCode` in prose.

## Directory map

| Path               | Role                                                        |
| :----------------- | :---------------------------------------------------------- |
| `src/server/`      | MCP server, tool handlers, OpenCode gateway, result budgets |
| `src/ui/`          | Preact MCP App: inline card and side pane                   |
| `src/shared/`      | Wire schemas, service contracts, constants                  |
| `skills/delegate/` | The delegation protocol Antigravity follows                 |
| `scripts/`         | Plugin staging, release checks, and packaged-server test    |
| `tests/`           | Vitest suites with a fake gateway; no network needed        |
| `assets/`          | Logos and badges for the README and the plugin              |

## Verify

```sh
pnpm install --frozen-lockfile
pnpm run check
pnpm run stage
pnpm run verify
reuse lint
agy plugin validate --strict dist-plugin
```

Use `pnpm` alone.

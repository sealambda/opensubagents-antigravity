# Security policy

Report a vulnerability privately. Never open a public issue, pull request, or discussion for it.

The [Sealambda security policy](https://github.com/sealambda/.github/blob/main/SECURITY.md) defines
coordinated disclosure, modeled on ISO/IEC 29147: what to include, acknowledgement within 5 business
days, a default disclosure date 90 days after the report, the good-faith rules, and credit. There is
no bug bounty. This page adds only what is specific to this plugin.

## How to report

Use
[GitHub private vulnerability reporting](https://github.com/sealambda/opensubagents-antigravity/security/advisories/new)
on this repository.

Include the plugin version or commit, your Antigravity and OpenCode versions, the steps to reproduce,
and the impact. Remove credentials and private code from logs.

## Supported versions

| Version               | Supported |
| --------------------- | --------- |
| `1.x` / latest `main` | Yes       |
| `< 1.0`               | No        |

## In scope

The plugin is a local MCP server between Antigravity and your OpenCode service. Model output, tool
output, diffs, permission descriptions, and form text are untrusted input. A break of one of these
boundaries is a security bug:

- **Workspace containment:** a `file://` link is offered only for a path whose `fs.realpath`,
  following symlinks, is inside the workspace.
- **Script injection:** the UI never uses `innerHTML`, including for Markdown. Any XSS from untrusted
  input counts.
- **Self-approval:** there are zero app-only tools, and neither the model nor the UI can approve a
  permission or answer a form.
- **Managed-session ownership:** without `OPENCODE_ALLOW_UNMANAGED_SESSIONS=1`, tools refuse sessions
  that this plugin did not create.
- **Result size:** a tool result stays below Antigravity's 1 MiB envelope cap.
- **Supply chain:** the dependencies, build, CI workflows, and release archive.

## Out of scope

- What a subagent can do as your OS user under your OpenCode
  [permission policy](https://opencode.ai/docs/permissions). This plugin is not a sandbox.
- The `conversationID` filter on session lists. It scopes what the UI shows and is not access control:
  a caller can supply the argument, and an explicit `sessionID` works across conversations.
- Vulnerabilities in OpenCode, Antigravity, or model providers. Report those to their maintainers.

## Audit status

No independent third party has audited this plugin.

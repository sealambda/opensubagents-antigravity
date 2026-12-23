# Contributing to OpenSubagents for Antigravity

Thank you for helping. This guide covers how a change gets from your machine to `main`. It applies to
people and to AI agents.

This repository follows the
[Sealambda contributing guide](https://github.com/sealambda/.github/blob/main/CONTRIBUTING.md). Note
two rules here that differ from it, both explained below: every commit carries a
[DCO 1.1](https://developercertificate.org/) `Signed-off-by` trailer, and pull requests land on
`main` by **Squash and merge**.

## Before you start

- **A bug or a feature:** open an issue with the form that fits. For a vulnerability, follow
  [`SECURITY.md`](SECURITY.md) and never open a public issue.
- **A change to an invariant, a tool contract, or a dependency:** open an issue first and agree on
  the approach. The invariants live in
  [`AGENTS.md`](https://github.com/sealambda/opensubagents-antigravity/blob/main/AGENTS.md).
- **Anything smaller:** send the pull request.

Everyone who takes part follows the [Code of Conduct](CODE_OF_CONDUCT.md).

## Setup

Use Node.js 26 LTS (see [`.node-version`](.node-version)) and
[pnpm](https://pnpm.io/installation) 12. Use `pnpm` alone, never `npm`, `npx`, `yarn`, or `bun`.

```sh
git clone https://github.com/sealambda/opensubagents-antigravity.git
cd opensubagents-antigravity
pnpm install --frozen-lockfile
```

## Verify

```sh
pnpm run check                            # typecheck, lint, test, build
pnpm run stage                            # assemble dist-plugin/
pnpm run verify                           # release checks, the same gate CI and releases run
reuse lint                                # REUSE 3.3 compliance
agy plugin validate --strict dist-plugin  # validate the packaged plugin
```

CI runs every command except the last on each pull request. Run `agy plugin validate` locally when
you change `plugin.json`, `mcp_config.json`, `skills/`, or `scripts/stage-plugin.mjs`.

`reuse` is the [REUSE helper tool](https://github.com/fsfe/reuse-tool). `pnpm run format` applies
Biome formatting. Tests run without network access.

## Commits

```text
type(scope): summary in the imperative

Why the change exists: the problem, and why this is the fix.

Assisted-by: <tool> (<model>)
Signed-off-by: Your Name <you@example.com>
```

- Follow [Conventional Commits 1.0.0](https://www.conventionalcommits.org/en/v1.0.0/).
- **Sign off every commit** with `git commit -s`. The trailer certifies the Developer Certificate of
  Origin 1.1. There is no contributor license agreement, and you keep your copyright. Only a person
  signs off.
- **Sign every commit** with an SSH key that you also add to GitHub as a signing key:

  ```sh
  git config --global gpg.format ssh
  git config --global user.signingkey ~/.ssh/id_ed25519.pub
  git config --global commit.gpgsign true
  ```

- **Disclose AI help** with the `Assisted-by: <tool> (<model>)` trailer. Never name an AI in
  `Co-authored-by`.

## Pull requests

- **One pull request is one change.** Target 200 to 400 changed lines. The hard ceiling is 1,000;
  split a larger change into several pull requests.
- **The title and description become the squash commit on `main`.** Write the title as a
  Conventional Commit, keep the description concise for `git log`, and delete template comments. If
  an AI tool helped, end the description with `Assisted-by: <tool> (<model>)` (do not repeat
  `Signed-off-by` in the description; GitHub carries it from your commits and web sign-off).
- **Open it as a draft** and fill in the template. Mark it ready when CI passes and you have run any
  applicable local checks under [Verify](#verify). Do not paste CI output: GitHub Checks is the
  record. Under `Verification`, report only checks CI does not run and anything you could not test.
- Add a test for changed behavior, and update `README.md` and `skills/delegate/SKILL.md` when tool
  behavior changes.
- Keep the version in `package.json` and `plugin.json` identical.
- Pin GitHub Actions to a full commit SHA with a version comment.
- For UI changes, post light and dark screenshots as a pull request comment so they stay out of
  `git log`.
- **Keep private data out** of issues, pull requests, and logs: tokens, session secrets, local paths,
  and private code.

A maintainer reviews the pull request and lands it with **Squash and merge** (removing any leftover
template comments and the `## Self-review` checklist, and keeping `Assisted-by` and `Signed-off-by`
together in the final paragraph so Git parses both trailers). Nobody pushes to `main`. To undo a
landed pull request, revert its commit in a new pull request.

Renovate is the exception to sign-off and review: it merges its non-major npm updates once CI passes.
Major updates, `@opencode/client`, `effect`, GitHub Actions, and lockfile maintenance wait for a maintainer.

## AI assistance

AI tools are welcome. These rules keep a person answerable for every contribution. They apply to
maintainers too.

- **You are the author.** You have read and run the change, and you can explain every line without
  the tool. Only you add `Signed-off-by`.
- **Disclose it everywhere.** A commit carries the `Assisted-by` trailer. A pull request
  description, issue, review, or comment that an AI helped write ends with the same line.
- **No autonomous agents.** An agent does not open issues or pull requests, post comments, or answer
  review questions on its own.
- **Security reports:** reproduce the finding yourself before you report it.

Maintainers can close AI output that nobody disclosed or reviewed.

## Maintainers and roles

| Role        | Who                                                        | Can do                                                             |
| :---------- | :--------------------------------------------------------- | :----------------------------------------------------------------- |
| Contributor | Anyone                                                     | Open issues, and send pull requests from a fork.                   |
| Maintainer  | The accounts in [`.github/CODEOWNERS`](.github/CODEOWNERS) | Triage, review, land pull requests, and apply the Code of Conduct. |
| Admin       | The owners of the account that hosts the repository        | Change repository settings and secrets, and publish releases.      |

## Code and accessibility

- **TypeScript:** strict TypeScript 7.1. No `any`, non-null assertions, or disabled lint rules.
- **Server:** Effect for services, errors, and concurrency. Wire schemas live only in
  `src/shared/schema.ts`.
- **Tools:** four tools, zero app-only tools.
- **UI:** Preact `h()` calls with no JSX, and no `innerHTML` or `dangerouslySetInnerHTML`.
- **Styling:** Tailwind CSS v4 tokens mapped to the SEP-1865 host CSS variables.
- **Accessibility:** WCAG 2.2 AA, and AAA where practical: keyboard operation, visible focus,
  accessible names, sufficient contrast, and reduced motion.
- **Branding:** follow the [OpenCode brand guidelines](https://opencode.ai/brand). Write `OpenCode`
  in prose and `opencode` only in code and package names.

## Licensing

<!-- REUSE-IgnoreStart -->

First-party code is under the [Mozilla Public License 2.0](LICENSE). Start every new TypeScript or
JavaScript file with `// SPDX-License-Identifier: MPL-2.0`. Cover a file that has no header in
[`REUSE.toml`](https://github.com/sealambda/opensubagents-antigravity/blob/main/REUSE.toml), so that
the repository stays
[REUSE](https://reuse.software/spec-3.3/) compliant.

<!-- REUSE-IgnoreEnd -->

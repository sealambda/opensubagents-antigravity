<!--
The title is a Conventional Commit, for example `fix(server): refuse to cancel unmanaged sessions`.
The title and description become the squash commit on `main`. Delete comments before merging.
Guide: https://github.com/sealambda/opensubagents-antigravity/blob/main/CONTRIBUTING.md
-->

## Why

<!-- The problem, and the issue it belongs to (`Closes #123`). -->

## Change

<!-- What changed, and why this is the fix. Name anything a reviewer should read first. -->

## Verification

<!--
CI runs `reuse lint`, `pnpm run check`, `pnpm run stage`, and `pnpm run verify`, so do not paste
their output here. Report only what CI does not cover (such as `agy plugin validate --strict
dist-plugin` or manual Antigravity Desktop checks) and say what you could not test.
-->

## Self-review

- [ ] I read the whole diff and can explain every line.
- [ ] Tests cover the changed behavior, and `README.md` and `skills/delegate/SKILL.md` match it.
- [ ] UI changes include screenshots in light and dark themes (in a PR comment).
- [ ] The description holds no local paths, tokens, session secrets, or private code.

## AI assistance

<!--
Delete this section if no AI tool helped.
Otherwise note what the tool did, add a blank line, and end with:
Assisted-by: <tool> (<model>)
Sign off your commits with `git commit -s`, not this description.
Policy: https://github.com/sealambda/opensubagents-antigravity/blob/main/CONTRIBUTING.md#ai-assistance
-->

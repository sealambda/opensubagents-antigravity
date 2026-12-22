<!--
The title is a Conventional Commit, for example `fix(server): refuse to cancel unmanaged sessions`.
It becomes the commit subject on `main`, because pull requests land by squash.
Open the pull request as a draft until the gates pass.
Guide: https://github.com/sealambda/opensubagents-antigravity/blob/main/CONTRIBUTING.md
-->

## Why

<!-- The problem, and the issue it belongs to (`Closes #123`). -->

## Change

<!-- What changed, and why this is the fix. Name anything a reviewer should read first. -->

## Verification

<!--
Run the full gate, and paste each command's output and exit code:
- `pnpm run check`
- `pnpm run stage`
- `pnpm run verify`
- `agy plugin validate --strict dist-plugin`
- `reuse lint`
Say what you could not test.
-->

```text
```

## AI assistance

<!--
Delete this section if no AI tool helped.
Otherwise say which tool and model, and what it did. End the description with the trailer:
Assisted-by: <tool> (<model>)
Policy: https://github.com/sealambda/opensubagents-antigravity/blob/main/CONTRIBUTING.md#ai-assistance
-->

## Self-review

- [ ] I read the whole diff and can explain every line.
- [ ] Tests cover the changed behavior, and `README.md` and `skills/delegate/SKILL.md` match it.
- [ ] UI changes include screenshots in light and dark themes.
- [ ] The description holds no local paths, tokens, session secrets, or private code.

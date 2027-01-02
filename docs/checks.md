# Checks and the macOS test job

## The check command

`bun run check` is the one merge check. It runs, in order:

1. `bun --check`: type-checks `src`, `test`, `examples` and `templates` (root `tsconfig.json`).
2. `oxlint`: lints with `.oxlintrc.json` (oxlint 1.100.0, pinned).
3. `bun run format:check`: `oxfmt --check` (`.oxfmtrc.json`, oxfmt pinned) on the code and style files changed against `origin/main`, by explicit path (`scripts/format-check.ts`). It is off, and says so, until `.git-blame-ignore-revs` exists at the repo root.
4. `bun test`.

Steps 1 and 2 are also available alone as `bun run check:static`. It needs Bun 1.5 or newer, because `bun check` arrived in 1.5.

The script is spelled `bun --check`, not `bun check`: with a `check` script in `package.json`, Bun runs the script for `bun check`, which would call itself without end.

`test/check.test.ts` plants a type error and then a lint error in a scratch project and shows `check:static` exits non-zero for each. It runs `check:static`, not `check`, so the test never starts `bun test` again.

The web page (`ui/`) type-checks with `bun check` (run from `ui/`, where there is no `check` script); `bun run build` does it first. ESLint is gone.

## Pre-push hook

`.githooks/pre-push` runs `bun run check` and refuses the push when it fails. `bun install` turns it on (the `prepare` script sets `core.hooksPath`).

## Decision: the test job stays on `macos-latest`

About 40 tests need macOS: launchd, `flock`, job locks and the CLI verbs that reach them. Cronfish is a macOS scheduler, so those paths are the product, not incidental. On Linux they fail or get skipped, so moving the job would stop the required check from covering them. Public repositories run macOS runners at no cost, so staying has no price beyond a slower runner queue. The job stays on `macos-latest`; a Linux job could be added later for the checks that do not need macOS, but that is not needed now.

Until the required check runs `bun run check` on CI, running it on Linux reports those macOS-only tests as failures; that is the platform, not the change.

# Contributing

This is a private personal project, but the conventions below apply to anyone (human or agent) touching the repo.

## Where things live

| If you need... | Look at |
|-|-|
| How to run the app locally | [README.md](README.md) |
| Architecture, code style, module boundaries | [AGENTS.md](AGENTS.md) |
| Design intent for a subsystem | [`design/`](design/) |
| What's queued / in progress | [todo.md](todo.md), [progress.md](progress.md) |
| What changed and when | [`changelog.d/`](changelog.d/) (one Markdown fragment per PR) |
| Running in production | [deploy.md](deploy.md) |

## Local workflow

Before pushing, run:

```bash
pnpm typecheck && pnpm lint && pnpm knip && pnpm depcruise && pnpm test && pnpm --filter web test
```

The web tests need Chromium once per checkout: `pnpm --filter web exec playwright install chromium`.

For changes that affect prompts, tools, or LLM/embedding requests, also re-record fixtures and run integration tests:

```bash
pnpm test:record
pnpm test:integration
```

CI is strict — unmatched LLM requests fail the build.

## Branching & PRs

- Branch from `main`. One logical change per branch.
- Open a PR against `main`. CI must be green before merge.
- Keep PRs reviewable — split mechanical refactors from behavioural changes when practical.
- The PR title is what ends up in the auto-generated GitHub release notes (semantic-release reads it), so it must follow Conventional Commits — see below.
- A PR that changes shipped behaviour adds one fragment under [`changelog.d/`](changelog.d/): `YYYY-MM-DD-short-slug.md`, with a slug no parallel PR of the same day would pick, in plain Markdown. A docs-only PR adds none. Never edit existing fragments.

## Conventional Commits

All commit messages **and PR titles** follow [Conventional Commits](https://www.conventionalcommits.org/):

```
type(scope): description

[optional body]

[optional footer]
```

**Type** drives the release:

| Type | Version bump | Use for |
|-|-|-|
| `fix` | patch | Bug fixes |
| `feat` | minor | New user-visible behaviour |
| `feat!` or `BREAKING CHANGE:` footer | major | Anything that breaks an existing contract |
| `perf` | patch | Performance improvements |
| `refactor`, `test`, `docs`, `chore`, `ci`, `build` | none | Internal changes, no release cut |

**Scope** is optional but encouraged when the change is localised: `feat(transport): add Slack adapter`, `fix(memory): handle empty recall result`. Use the module name from `apps/server/src/` (or `web` for `apps/web/`) as the scope.

**Description** is imperative, lowercase, no trailing period: `add X`, not `Added X.` or `Adds X`.

Examples:

```
feat(agent): stream tool_use blocks to transport
fix(transport): preserve message order across debounce window
refactor(memory): extract Hindsight client into provider interface
chore: bump drizzle-orm to 0.46
```

Wrong format = no release. The PR title check runs commitlint (the `pr-title` job in `.github/workflows/ci.yml`, configured by `commitlint.config.js`) and blocks merge if the title doesn't parse.

## What CI runs

`.github/workflows/ci.yml` on every PR and push to `main`. A PR that changes only docs runs the job that detects it, PR Title, Schema ⇒ design doc and Required Checks:

| Job | What |
|-|-|
| **PR Title** | Validates Conventional Commits format (PRs only) |
| **Schema ⇒ design doc** | Fails a PR that changes a store schema, a migration or a `jsonbZod` column's Zod schema without touching `design/`. A PR body line that is exactly `[schema-only]` waives it (PRs only) |
| **Typecheck, Lint & Knip** | `pnpm typecheck && pnpm lint && pnpm knip && pnpm depcruise` |
| **Connector contract** | `buf lint`, `buf breaking`, and that the generated code matches the `.proto` files |
| **Unit Tests** | `pnpm test:unit`, the `unit` project of `pnpm test` (PGlite, mocked LLM) + Codecov upload on pushes to `main` |
| **Unit Tests (Pyodide)** | `pnpm test:unit-pyodide`, the `unit-pyodide` project of `pnpm test`: the files that boot Pyodide, beside Unit Tests + Codecov upload on pushes to `main` |
| **Integration Tests** | `pnpm test:integration` against testcontainers + llmock fixtures |
| **Hadolint** | Lints the Dockerfiles |
| **Skills Runtime** | ruff, pyrefly and pytest over the Python skills runtime |
| **Web Tests** | `pnpm --filter web build` and `pnpm --filter web test` (Vitest Browser Mode on Chromium) |
| **E2E Tests** | Bakes the `cogmo` image and runs `pnpm test:e2e` against it. Always on pushes to `main`; on a PR that changes code, in every run while it carries the `e2e` label |
| **Container E2E** | On every push to `main` and every PR that changes code, calls `.github/workflows/container-e2e.yml`: the suites that run task containers, on amd64 and arm64 runners, under `runc` on a rootless Docker daemon, against the skills and devbase images the commit builds. A skipped test fails it |
| **Required Checks** | Aggregates the jobs above; the merge gate |

Labels start no CI run. Adding `e2e` runs `.github/workflows/e2e-request.yml`, which waits for the PR's newest CI run. If that run's latest attempt already ran E2E, passed or not, nothing more happens. Otherwise, if it passed, it is rerun; the rerun includes E2E when the PR changes code. Wait for that rerun before merging: until it starts, the earlier green run stands, and auto-merge can merge on it. If the run failed before E2E, the request reruns nothing and fails: push a fix, or use "Re-run all jobs" ("Re-run failed jobs" keeps the earlier label read).

## Release process

Releases are cut on demand, not on every merge. The version is never bumped by hand: semantic-release computes it from the Conventional Commit titles merged since the last tag (the `conventionalcommits` preset, so a `!` after the type or scope marks a breaking change as well as a `BREAKING CHANGE:` footer).

1. Merge PRs with Conventional Commit titles. A breaking change needs `!` (`feat(infra)!: …`) or a `BREAKING CHANGE:` footer to produce a major. Write the footer, in a commit message: the release notes show its text, and a `!` alone only repeats the title.
2. Dispatch `.github/workflows/release.yml` from `main` — Actions → Release → Run workflow, or `gh workflow run release.yml --ref main`. The run:
   - Waits for every check on `main` HEAD to be green (the `skip_ci_check` input bypasses this when an external check is stuck).
   - Runs `semantic-release`: reads commits since the last tag, computes the next version, generates release notes, and creates the GitHub release and `vX.Y.Z` tag.
3. If a release was published, the same run calls `.github/workflows/publish.yml`:
   - Derives the version from the tag at HEAD (Dunamai).
   - Builds `ghcr.io/<owner>/cogmo`, `cogmo-devbase` and `cogmo-skills` for amd64 and arm64 and pushes them untagged.
   - Runs the Container E2E suites against the pushed devbase and skills images, on both architectures.
   - Tags all three `<version>` and `latest`. If a suite fails, nothing is tagged: the version has no images until a re-run passes.

If a release has no images, use "Re-run failed jobs" on its run. If Publish never started, or its digests have expired (7 days), run it on the tag: `gh workflow run publish.yml --ref vX.Y.Z`. It also moves `latest`, so do this for the newest release only. Publish refuses a commit without a release tag, and dispatching Release again on a released commit does nothing.

`chore:`/`docs:`/`refactor:`/etc. commits land in `main` without producing a version on their own. The next release that includes a `feat:` or `fix:` picks them up.

A commit whose message contains `[skip release]` (or `[release skip]`) is ignored when semantic-release computes the version, so it cannot trigger a release or raise the bump on its own. It still appears in the next release's notes; to keep a change out of a release entirely, revert it before dispatching.

## Code style

See [.agents/rules/code-style.md](.agents/rules/code-style.md).

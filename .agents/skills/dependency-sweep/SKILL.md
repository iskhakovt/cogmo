---
name: dependency-sweep
description: Runs a workspace-wide dependency sweep — bumping packages, majors, toolchain pins and base images — with the behavioural-diff and verification steps that a green build does not cover. Use when bumping dependencies, taking a major, refreshing pins, or acting on a batch of Dependabot PRs.
when_to_use: "Trigger phrases: bump the deps, dependency sweep, update everything, take the majors, refresh the pins, we haven't touched this repo in a while, handle the Dependabot PRs."
argument-hint: "[scope, e.g. 'minors only' or 'everything including majors']"
---

# Dependency sweep

A sweep's real risk is not a build that breaks. It is a dependency that changes
behaviour while `tsc` and the whole test suite stay green. Budget most of the
effort for finding those, because nothing in the toolchain will point at them.

## Order of work

One commit per group, verified before the next goes in, so a bisect lands on a
single group:

1. Patch + minor on `1.x` and above.
2. `0.x` minors — semver gives no protection here; treat each as a major.
3. Majors, one at a time.
4. Toolchain pins, base images, GitHub Actions, devcontainer images.
   - Compare every pinned image with its newest release, including the ones
     Dependabot watches: no PR doesn't mean no update.
   - Read the log of Dependabot's latest run per ecosystem for "already
     exists", and check each PR it names is open. A closed, unmerged one blocks
     that version until it is reopened, and a tag such as `26-slim` is always
     the same version:

     ```sh
     gh run list -w "Dependabot Updates" -s completed -L 100 \
       --json databaseId,displayTitle \
       -q 'map(select(.displayTitle | contains(" for ") | not))
           | unique_by(.displayTitle | split(" ")[0])[].databaseId' |
       xargs -I{} gh run view {} --log | grep "already exists"
     ```
5. Vendored artefacts no dependency tool watches. `apps/server/data/litellm-models.json`
   is the known one: nothing reports it stale, and a missing model silently
   falls back to `DEFAULT_LIMITS` (128k context, 4096 output) with only a
   deduplicated WARN. Refresh it with `pnpm tsx scripts/refresh-litellm-models.ts`
   from `apps/server` (LiteLLM's registry, and OpenRouter's list for
   `openrouter/*`), then diff it for removed keys and grep the repo for any it
   names before taking it: upstream retires models, and a source can drop a
   whole namespace.

## For every major: diff the behaviour, not just the types

`pnpm outdated -r` and a green suite tell you nothing about this. For each
major, read the upstream CHANGELOG or migration guide looking specifically for
**behaviour that moved under an unchanged signature**, then grep our call sites
for it. Things this has actually caught:

- A provider stopped sending a request field but kept requiring it in the
  response schema, so calls were billed and then failed validation.
- A new enum member appeared upstream and fell through our `string`-typed
  mapper into the wrong branch. Retype such mappers to the SDK union with an
  exhaustiveness guard so the *next* addition is a compile error.
- A list method became a lazily-paged async iterator, so `.items` silently read
  only the first page.
- A duration helper started clamping sub-second values up to one second.
- A transport gained a read-buffer cap whose overflow closes the connection.
- A stdlib set moved inside the runtime bundle, changing what must be
  explicitly loaded.

## When behaviour matters, read the installed source

Do not infer semantics from an API surface or a README. Read
`node_modules/.pnpm/<pkg>@<version>/...` or trace the real thing. Every
expensive mistake in this repo's sweeps came from reasoning about a library
instead of reading it, and each was settled in minutes once actually checked:

- `p-retry` throws an `AbortError`'s `originalError` **before** consulting
  `shouldRetry`, so an `AbortError` subclass never reaches the caller as itself
  and a predicate paired with one never runs. Use `shouldRetry` alone whenever
  the caller must discriminate on error type.
- `git commit` spawns `git maintenance run --auto --detach`, which keeps writing
  into `.git/` after the command returns — visible only under `GIT_TRACE=1`.
- pnpm's `engineStrict` ignores dependency `engines` entirely and only warns
  about the current project's own.
- `ls-engines` collapses an `||`-gapped engine intersection to `>= <lowest>`,
  so it reports a range admitting an excluded major as an exact match.

## Advisories and overrides

`pnpm audit --prod` is the target, and a sweep is the moment to retire
`overrides:`. For each entry, delete it, re-resolve, and confirm the patched
range still arrives on its own — that is what the block's own comment
prescribes. Record the margin: an entry resolving to exactly the floor its
override enforced will regress the moment a parent narrows its range, because
an `overrides:` floor ratchets and a satisfied lockfile entry does not.

## Record/replay fixtures

Four mocks share `RECORD=1` (llmock, fal, openai-voice, xAI) and each
guards on its own upstream key, so only adapters with keys in `.env` re-record.
Re-record when prompt structure, tool sets, models, or an SDK's wire format
changed. Then **verify each cassette in replay mode**, the mode CI runs.

`skill-authoring.integration.test.ts` replays only the model: the CLI repeats
the recorded edits and the pre-submit judges them on the new tree. It needs a
re-record (its header has the steps) on a `CLAUDE_CODE_VERSION` bump, and, when
the recording took a fix pass, on a toolchain change (uv, `TOOL_PINS` in
`src/skills/toolchain-codegen.ts`, pydantic, the skills image's Python) that
alters the suite output the fix prompt quotes. Try the replay first. A record run calls
Anthropic only (design/testing.md → Skill-Authoring Integration → Fixtures).

Two traps:

- `pnpm test:record -- <file>` silently ignores the file filter and re-records
  the entire integration tier against every live upstream. Scope a recording
  with `RECORD=1 pnpm exec vitest run --project integration <file>`.
- Fixture matching is `(method, path)` FIFO. A random per-test UUID appearing in
  a URL must be pinned to a fixed string, or replay will not match.

## Gates: what each one actually covers

| Command | Time | Covers |
|-|-|-|
| `pnpm lint` | ~2s | Biome across the workspace. Also enforced by Claude Code's Stop hook. |
| `pnpm typecheck` | 30–37s | All three packages. Deliberately not in a hook — too slow per turn. |
| `pnpm test` | ~140s | Unit tier only. |
| `pnpm test:integration` | ~3min | Needs Docker. Run peers together, not one file alone. |

**None of the above builds the Docker image or bundles the web SPA.** That gap
has bitten: deleting a directory left a `COPY` in the root `Dockerfile`
pointing at nothing, and only the label-gated e2e job builds the image. After
any change to root files, `Dockerfile`, `.dockerignore`, or a workspace
manifest, either build the image locally or add the `e2e` label to the PR and
watch the CI rerun it starts once the PR's run is green; a failed run gets no
rerun. Don't merge before the rerun starts. The label stays until you remove
it, and every CI run on the PR includes e2e while it does.

On NixOS the browser-driven web tests need `nix develop` — Playwright's
prebuilt `chrome-headless-shell` is missing 22 shared libraries otherwise.

## Every new guard must be verified failing

A canary that has only ever been observed passing is not a guard. Break the
thing it watches and confirm it goes red, then restore. This repo has shipped
an engines check that silently skipped 40% of its inputs, a test double that
asserted a contract the library does not offer, and an integration test that
could not fail on the wire shape it existed to pin — all green throughout.

Prefer pinning the failing direction as a permanent test over a one-off manual
check, so it stays verified.

## Landing it

- One changelog fragment in `changelog.d/`, present tense, describing what the
  code *is*. No review-round narrative, no intermediate states that never
  shipped — the commits own that history.
- Before requesting review, re-read the full diff and refresh the PR title and
  body. On a long sweep both drift: a title naming "two defects" after a dozen
  landed, a test count from twenty commits ago.
- Type the PR so semantic-release does the right thing. Squash-merge feeds the
  PR title to the analyser, so `chore` on a sweep carrying behavioural fixes
  ships them without cutting a release.

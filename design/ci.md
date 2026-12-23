# CI

What the GitHub Actions setup must guarantee, how GitHub evaluates the merge gate, and the layout that meets both. The workflows live in `.github/workflows/`; [CONTRIBUTING.md](../CONTRIBUTING.md) → What CI runs summarizes the jobs.

## Requirements `[proposed]`

| # | Requirement | Today |
|-|-|-|
| R1 | **One required check.** `Required Checks` aggregates every CI job, so a job joins the gate through `needs:`, never through a ruleset edit. | Met |
| R2 | **Fail closed.** A job that errors, is cancelled, or is skipped outside an allowed case fails the gate. A broken path filter fails the run; it never skips it. | Met: alls-green, and `changes` is not an allowed skip |
| R3 | **A CI run is a full evaluation of its commit.** The gate reads only the newest CI run (Gate semantics), so the CI workflow can't hold a run that tests less than the suite. | Met, by running the full suite on every event |
| R4 | **No duplicate runs.** A CI run starts only for a push, an open or a reopen. An E2E request reruns the newest run instead of starting one. | Met: labels start no CI run; `e2e-request.yml` reruns the newest one |
| R5 | **Doc-only PRs pass in about a minute.** | Met: `changes` path filter |
| R6 | **E2E** runs on every push to `main`. On a PR that changes code it runs on request, without a new commit, and a requested E2E that fails blocks the merge. | Met once the request's rerun starts: the `e2e` label, read live by every CI run (Target layout item 1 → Residuals) |
| R7 | **Release only from a green `main` HEAD.** | Met: `release.yml` waits up to 5 min for every non-Codecov check on HEAD; `skip_ci_check` overrides |
| R8 | **Deterministic and secret-free.** PR CI makes no live provider calls and needs no secret beyond optional Docker Hub pull auth, so Dependabot and fork PRs pass. | Met except fork PRs that change code: record/replay fixtures ([testing.md](testing.md)), but a fork's read-only token fails each `dorny/test-reporter` step those PRs run |
| R9 | **Supply chain.** Actions pinned to SHAs, `permissions: {}` by default, workflow linting, dependency review, CodeQL, the weekly audit, the 7-day release-age soak. | Met except workflow linting: no actionlint or zizmor |
| R10 | **Flakes are explained, not retried** (`.agents/rules/testing.md`). A failure on code that also passed is surfaced and tracked. | Partly: nothing retries, but a flake is noticed only by whoever reruns it |
| R11 | **Gate latency** under 10 min at p90. | Not met: median 8.7 min, p90 12.3 min |

## Gate semantics `[confirmed]`

Observed on this repo in November 2026; GitHub's documentation doesn't state these rules (Best practice → Several runs on one commit).

- **The required check.** The `main` ruleset requires one check, `Required Checks`, from GitHub Actions.
- **Which run counts.** GitHub reads that check from the newest run of the CI workflow on the PR's head SHA.
  - Older CI runs are ignored. #840 stayed blocked with every check green, because a label-triggered CI run newer than the full run reported no `Required Checks`.
  - Runs of other workflows neither satisfy nor block it. #822, #831, #833 and #834 were mergeable with a CodeQL or Dependency Review run newest.
- **When the check exists.** A run creates `Required Checks` only once every job it needs has finished; #837 and #838 had none mid-run. Until then the gate is pending.
- **Skips and reruns.** A job skipped by its `if:` reports success. A rerun adds an attempt to the same run, and the newest attempt is the run's result.

Consequences:
- **Full run or none.** An event either starts a full CI run or starts none. A cheaper CI run either reports `Required Checks` before the full run finishes, which makes the PR mergeable mid-test, or reports none, which blocks it.
- **No dispatch.** CI takes no `workflow_dispatch`. A dispatched run on a PR branch would become the newest CI run, and PR Title and Schema ⇒ design doc are allowed skips outside `pull_request`, so it could pass the gate without them.
- **Older runs only show.** A failure in an older run on the same SHA shows red in the PR's checks without blocking the merge.

## Today `[confirmed]`

| Workflow | Runs on | In the gate | Does |
|-|-|-|-|
| CI (`ci.yml`) | PR opened, synchronize, reopened; push to `main` | Yes, as `Required Checks` | Change detection, PR title, schema ⇒ design doc, typecheck + lint + knip, connector contract, hadolint, skills runtime (Python), unit and unit (Pyodide), web, integration, Container E2E; E2E on `main` and while a PR carries the `e2e` label |
| E2E Request (`e2e-request.yml`) | PR labeled | No | On the `e2e` label, waits for the newest CI run on the head and reruns it if it passed (Target layout item 1) |
| Container E2E (`container-e2e.yml`) | Called by CI on a push to `main` or a PR that changes code; called by Publish; dispatch | Yes, through CI | On an amd64 and an arm64 runner, the suites that run task containers, against this commit's skills and devbase images or the ones being published, under `runc` on a rootless daemon ([sandbox.md → Runtime](sandbox.md#runtime-confirmed)) it starts beside the runner's own, with `COGMO_TEST_HOST_ADDRESS` set; a skipped test fails it |
| CodeQL | PR to `main`, push to `main`, weekly | No | Static analysis |
| Dependency Review | PR | No | Flags vulnerable new dependencies |
| Dependency Audit | Weekly, dispatch | n/a | `pnpm audit --prod`, opening or updating an issue on findings |
| Release | Dispatch | n/a | semantic-release from a green `main` HEAD, then Publish |
| Publish | Called by Release, dispatch | n/a | The app, devbase and skills images for amd64 and arm64 to GHCR ([Publishing](#publishing-confirmed)), Trivy scan |
| GHCR Cleanup | Weekly, dispatch | n/a | Prunes old image versions |

### Publishing `[confirmed]`

`publish.yml` builds the three images on a native runner per platform and pushes each by digest, untagged. It then runs Container E2E on both architectures against the devbase and skills digests it pushed, and only then tags.

- **A release can't skip the suites.** `skip_ci_check` overrides the release gate, and a dispatch of Publish has none, so Publish runs the suites itself. CI's run also tests a different build: the release builds without a cache, so its OS packages can be newer.
- **All images or none.** The tagging job waits on every build and both architectures' suites. `tag-release-images.sh` tags nothing until it has read that each image's digests cover both platforms, and tags `cogmo` last, since it pulls the other two by its own version. **Residual:** a registry failure between two tags can leave `cogmo-devbase` or `cogmo-skills` tagged without `cogmo`; re-running the job tags the rest.
- **A failure after the version is cut.** semantic-release has created the git tag and the GitHub release before Publish starts, so a failed suite leaves a version with no images. "Re-run failed jobs" repeats a flake, for the 7 days the digest artifacts last. Dispatching Publish on the tag builds the images from the start, also when Publish never ran; Release does nothing on a commit that is already released. A real failure needs a fix and the next release.
- **Only a release tag is published.** Publish refuses a commit without a tag for its version. The app names the devbase and skills images by its own version, and an untagged commit's version holds a `+`, which no image tag can.
- **Trivy scans amd64 only,** so a CVE in a package only the arm64 images carry goes unreported.

### Measurements

Measured on the 150 PRs merged between 2026-10-21 and 2026-11-26, and on `main`'s last 100 commits:

- **Volume.** 4.2 PRs merge a day, 27% of them Dependabot's.
- **Runs per merged head.** 1.05 for agent PRs, 2.24 for Dependabot's: Dependabot added `dependencies` and an ecosystem label to every PR, and CI then ran on each label.
- **Latency.** The gate takes a median 8.7 min and 12.3 min at p90, from run start to `Required Checks`.
  - Unit Tests, then running both unit projects, is the critical path: median 8.4 min, p90 11.7.
  - Integration takes 3.5 min, web 0.8, and typecheck + lint + knip 0.7.
- **Concurrency.** A code PR's CI run was 13 jobs (14 with E2E). CodeQL added 3, Dependency Review 1 and, on matching paths, Container E2E 1. They all draw on the account's 20 concurrent jobs on the Free plan, along with parallel agent PRs.
- **E2E on request.** 6 merged PRs in 36 days.
- **Flakes.** 2 of the 31 heads with several runs had runs that disagreed on identical code (#669 E2E, #779 Unit Tests). #823 and #826 (2026-11-24) did the same, and reruns hid it.
- **`main`.** One failed push run in 100 commits (#748, Unit Tests).

## Best practice `[research]`

Researched November 2026; sources under References.

- **Shape.** Well-run TypeScript monorepos keep one CI workflow: a change-detection job, path filtering inside the workflow, and an aggregator job as the one required check. Vitest, Vite and Astro all do this. Security linting and publishing live in workflows of their own. Biome runs about 28 workflows split by area, which works for an organization with a merge queue.
- **Path filters.** A workflow skipped by `on.paths` leaves its required check pending and blocks the merge, so required workflows filter inside the workflow, and the aggregator lists the skips it allows.
- **Merge queue.** Available only to organization-owned public repos, or to organization repos on Enterprise Cloud. Under a queue, checks report on `merge_group` as well as `pull_request`, and the queue is where expensive suites usually run.
- **Several runs on one commit.** No official tie-break rule exists. A GitHub Support reply quoted in community discussion #77942 says status checks "look up the status of the latest run". GitHub also advises unique job names across workflows.
- **On-demand jobs.** A `labeled` trigger starts a full new run for every label, Dependabot's included. A rerun through the API stays in the same run, re-runs dependent jobs (the aggregator among them), keeps the original actor's privileges, and is limited to 50 reruns of a run, within 30 days of it. ChatOps (`issue_comment`) runs on the default branch with a write token and needs its SHA pinned, or it is open to time-of-check/time-of-use attacks.
- **Shared setup.** A composite action, which Vitest uses, removes duplicated setup without changing check names. A reusable workflow reports as `<caller> / <job>`.
- **Speed.**
  - Vitest shards by file (`--shard`, the `blob` reporter, `--merge-reports`), which pays when test time dwarfs the roughly one minute of setup per job.
  - The Free plan runs 20 concurrent jobs per account (Pro: 40), and jobs beyond that queue.
  - The Actions cache is 10 GB per repo, so caches should be written from `main`.
  - "Affected only" runs follow the import graph, which misses cassettes, migrations, Dockerfiles and Python.
- **Flakes.** GitHub has no flake tracking. Codecov Test Analytics reads JUnit and flags tests that both fail and pass. Auto-retrying jobs is widely treated as hiding bugs.
- **Hardening.**
  - zizmor audits workflows for template injection, excessive permissions, and credentials persisted by `actions/checkout`.
  - Workflow lockfiles (`actions.lock`, GA 2026-10-28 on every plan) pin what composite actions pull in.
- **Dependabot.** `labels: []` is documented to disable labels and doesn't (dependabot-core#11783, open since 2025-03).

## Target layout `[proposed]`

Keep the shape: one `ci.yml`, path filtering inside it, one aggregator. It is the established layout, and on a user-owned repo with no merge queue it is the one that meets R1–R3. Change what misses a requirement:

1. **Labels start no CI run; E2E is requested by rerun (R3, R4, R6).** `[confirmed]`
   - **Triggers.** `ci.yml` runs on `opened`, `synchronize`, `reopened` and push to `main`.
   - **Concurrency.** The concurrency group stays per ref. A `reopened` run and a rerun attempt (`github.run_attempt > 1`) each get a group of their own, so a rerun for an older head can't cancel the run for a newer one.
   - **Live reads.** A rerun keeps its event payload, so CI reads from the API:
     - `changes` reads the PR's labels and fails when the read fails (R2);
     - PR Title reads the title, as Schema ⇒ design doc reads the body.
   - **The label stays until removed.** While a PR carries `e2e`, every CI run on it includes E2E, and whoever added the label removes it. CI doesn't remove it: a removal can race a newer push's run reading the labels, and a rerun of a Dependabot run lacks the write access. E2E was requested on 6 merged PRs in 36 days, so the extra E2E runs are few.
   - **`e2e-request.yml`** runs on `labeled`. Its job runs only for the `e2e` label, in a concurrency group keyed on the PR and the label name, so a newer `e2e` request replaces a pending one; each re-reads the head, so nothing is lost. The job:
     - does nothing if the PR's head SHA has no `pull_request` CI run yet, because that run's `changes` reads the label itself;
     - otherwise waits for the newest such run (by run ID) to finish. It never cancels it, since a cancel is asynchronous and races the rerun;
     - then reads the head and the newest run again. It does nothing if the PR closed or lost the label. It also does nothing if the head moved or a newer push cancelled the run, because the new push's run reads the label itself. If a newer run started on the same head (a reopen), it waits for that one instead;
     - stops if the run's newest attempt ran E2E;
     - reruns every job if the run passed. If the run failed, it reruns nothing and fails, so the failure gets investigated, not rerun away (R10). Its message says to push a fix or use "Re-run all jobs", since "Re-run failed jobs" keeps the earlier label read.
   - **Other labels,** Dependabot's included, run that workflow's skipped job and nothing in CI.
   - **Residuals.**
     - A request isn't a gate: until its rerun starts, the earlier green `Required Checks` stands, so whoever requests E2E waits for it before merging.
     - A failed request (an API error, the per-run rerun limit, a fork PR's read-only token) shows red but can't block the merge. The owner sees the red request.
2. **Shared setup.** `.github/actions/setup` (pnpm, Node, `pnpm install --frozen-lockfile`) replaces the steps CI's seven Node jobs, `container-e2e.yml` and `dependency-audit.yml` repeat.
3. **Unit tests split by project (R11).** `[confirmed]` Verified on #921: both jobs ran side by side and `Required Checks` waited for both. On that run, Unit Tests (Pyodide) took 4.7 min, and Unit Tests 10.3 min, without #920's PGlite changes and on a slow runner.
   - **Jobs.** Unit Tests runs the `unit` project (`pnpm test:unit`) and Unit Tests (Pyodide) the `unit-pyodide` project (`pnpm test:unit-pyodide`), the three files that boot Pyodide. `pnpm test` runs the two one after the other (`sequence.groupOrder`); as two jobs, the gate waits for the longer. Both are in the aggregator's `needs:` and allowed skips. A project added to `pnpm test` needs a job of its own.
   - **Reports.** Each job reports its own JUnit file and, on `main`, uploads coverage under the `unit` flag, which Codecov merges across uploads.
   - **Why not shards.** `--shard` splits by file, so a shard takes at least as long as its longest file. `unit-pyodide`'s three files run on 2 workers, `runner.register.test.ts` on one and the other two on the other, and the two sides take 2.5–4.5 min each on CI. The job can't beat that without splitting both sides' files or raising the worker cap. Sharding `unit` (the `blob` reporter and a merge job, Best practice → Speed) pays only when `unit` is the longer job.
   - **Job budget.** 16 jobs per run (17 with E2E) for a code PR that doesn't touch `.github/`.
4. **Workflow linting (R9).** A `workflows` job, gated on `.github/**` changes, runs actionlint and zizmor. Checkouts zizmor flags set `persist-credentials: false`. `actions.lock` follows once `gh actions-lock` reaches 1.0.
5. **Flake visibility (R10).** Every unit and integration JUnit report goes to Codecov Test Analytics, failed attempts included. A flagged test gets a todo entry and a root cause; nothing retries.
6. **Container E2E in the gate** `[confirmed]`.
   - Container E2E is a reusable workflow (`workflow_call`, plus `workflow_dispatch` for manual runs, since CI takes none). CI calls it on every push to `main` and every PR that changes code; it has no push or PR trigger and no path filter of its own. The skill-authoring suite, which runs there ([testing.md](testing.md#skill-authoring-integration-confirmed) → Skill-Authoring Integration), boots the whole server, so a narrower path list would miss changes that break it.
   - The calling job is in the aggregator's `needs:` and an allowed skip. It grants `contents: read` and `checks: write`, since a called workflow can't exceed its caller's permissions and CI's default is none. The called workflow sets no `concurrency`, so only CI's group cancels it. A called workflow gets no repository secrets unless its caller passes them, so the calling job passes the Docker Hub secrets by name, and Container E2E declares them under `workflow_call.secrets`.
   - **Both architectures.** It runs on an amd64 and an arm64 runner, each building the images natively, on every PR that changes code. A path filter would miss what breaks only on ARM: a dependency bump, a test image, the server code the suites boot.
   - **Cost.** Two jobs on every code PR, side by side and beside Unit Tests. On #1079 they took 4.3 min on amd64 and 5.4 min on arm64, the latter with an empty build cache, against a median 8.4 min for Unit Tests: neither is the gate's critical path.
7. **Dependabot.** The `labels: []` entries go. `[confirmed]`

## Not adopted `[proposed]`

- **Merge queue.** It needs an organization-owned repo. Moving cogmo to an organization changes the GHCR image path and the deploy pins. At 4.2 merges a day, with `main` green on 99 of 100 commits, the push run on `main` and the release gate cover post-merge breakage.
- **Separate required workflows.** See Best practice → Path filters.
- **CI split into reusable workflows.** Only Container E2E (layout item 6) has a second caller, Publish. Publish already is a reusable workflow, called by Release.
- **Retries,** of jobs or tests (R10, Best practice → Flakes).
- **ChatOps `/e2e`.** See Best practice → On-demand jobs; a label plus a rerun avoids the risk.
- **Affected-only runs.** See Best practice → Speed.
- **Dependabot auto-merge.** Every merge needs the owner's approval.

## Rollout `[proposed]`

One PR per slice, each verified on its own runs:

1. **Labels out of CI** (layout items 1 and 7) `[confirmed]`. Verified on #853:
   - a label other than `e2e` starts no CI run, and a request already waiting keeps waiting;
   - `e2e` added mid-run waits for the run;
   - `e2e` on a passed run reruns it through `GITHUB_TOKEN` with `actions: write`, and the rerun runs E2E and holds the gate until it ends;
   - `e2e` on a failed run reruns nothing and fails the request;
   - a push while a request waits leaves it doing nothing, and the push's run includes E2E.
2. **Composite setup** (2). A pure refactor; check names don't change.
3. **Unit tests split by project** (3). Measure gate latency over a week of PRs against R11.
4. **Workflow linting** (4), after fixing what zizmor reports on today's workflows.
5. **Flake visibility** (5), after confirming uploads work from Dependabot PRs, which get no repository secrets.
6. **Container E2E in the gate** (6) `[confirmed]`. Verified on #931:
   - a code change runs it as `Container E2E / Container suites (<arch>)`, and a green run passes `Required Checks`;
   - a failing container job fails `Required Checks`;
   - a newer push to the PR cancels the called run with CI's run.

   A doc-only PR skips it, an allowed skip like every other job gated on `changes`.

## References

- Merge queue availability: [GA changelog](https://github.blog/changelog/2023-07-12-pull-request-merge-queue-is-now-generally-available/), [merging with a merge queue](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/merging-a-pull-request-with-a-merge-queue)
- Required checks: [troubleshooting](https://docs.github.com/en/pull-requests/how-tos/merge-and-close-pull-requests/troubleshooting-required-status-checks), [about protected branches](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches), [community #77942](https://github.com/orgs/community/discussions/77942)
- Reruns: [re-running workflows and jobs](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/re-run-workflows-and-jobs)
- Limits: [Actions limits](https://docs.github.com/en/actions/reference/limits)
- Layouts: [Vitest CI](https://github.com/vitest-dev/vitest/blob/main/.github/workflows/ci.yml), [Vite CI](https://github.com/vitejs/vite/blob/main/.github/workflows/ci.yml), [Astro CI](https://github.com/withastro/astro/blob/main/.github/workflows/ci.yml), [alls-green](https://github.com/re-actors/alls-green)
- Sharding: [Vitest performance](https://vitest.dev/guide/improving-performance)
- Flakes: [Codecov Test Analytics](https://docs.codecov.com/docs/test-analytics)
- Hardening: [zizmor audits](https://docs.zizmor.sh/audits/), [workflow lockfiles GA](https://github.blog/changelog/2026-10-28-github-actions-workflow-lockfiles-are-generally-available)
- Dependabot labels: [dependabot-core#11783](https://github.com/dependabot/dependabot-core/issues/11783)

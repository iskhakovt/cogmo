# CI

What the GitHub Actions setup must guarantee, how GitHub evaluates the merge gate, and the layout that meets both. The workflows live in `.github/workflows/`; [CONTRIBUTING.md](../CONTRIBUTING.md) → What CI runs summarizes the jobs.

## Requirements `[confirmed]`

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
| R11 | **Gate latency** under 10 min at p90. | Not met: median 9.9 min, p90 12.8 min ([Measurements](#measurements)) |

## Gate semantics `[confirmed]`

Observed on this repo; GitHub's documentation doesn't state these rules (Best practice → Several runs on one commit).

- **The required check.** The `main` ruleset requires one check, `Required Checks`, from GitHub Actions.
- **Which run counts.** GitHub reads that check from the newest run of the CI workflow on the PR's head SHA.
  - Older CI runs are ignored. A newer run that reports no `Required Checks` blocks the merge with every check green.
  - Runs of other workflows neither satisfy nor block it.
- **When the check exists.** A run creates `Required Checks` only once every job it needs has finished. Until then the gate is pending.
- **Skips and reruns.** A job skipped by its `if:` reports success. A rerun adds an attempt to the same run, and the newest attempt is the run's result.

Consequences:
- **Full run or none.** An event either starts a full CI run or starts none. A cheaper CI run either reports `Required Checks` before the full run finishes, which makes the PR mergeable mid-test, or reports none, which blocks it.
- **No dispatch.** CI takes no `workflow_dispatch`. A dispatched run on a PR branch would become the newest CI run, and PR Title and Schema ⇒ design doc are allowed skips outside `pull_request`, so it could pass the gate without them.
- **Older runs only show.** A failure in an older run on the same SHA shows red in the PR's checks without blocking the merge.

## Today `[confirmed]`

| Workflow | Runs on | In the gate | Does |
|-|-|-|-|
| CI (`ci.yml`) | PR opened, synchronize, reopened; push to `main` | Yes, as `Required Checks` | Change detection, PR title, schema ⇒ design doc, typecheck + lint + knip + import direction, connector contract, hadolint, skills runtime (Python), unit and unit (Pyodide), web, integration, Container E2E; E2E on `main`, and on a PR that changes code while it carries the `e2e` label |
| E2E Request (`e2e-request.yml`) | PR labeled | No | On the `e2e` label, waits for the newest CI run on the head and reruns it if its latest attempt passed without running E2E (Target layout item 1) |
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
- **All images or none.** The tagging job waits on every build and both architectures' suites, and tags nothing unless it has a digest per image and platform. It tags `cogmo` last, since it pulls the other two by its own version. **Residual:** a registry failure between two tags can leave `cogmo-devbase` or `cogmo-skills` tagged without `cogmo`; re-running the job tags the rest.
- **A failure after the version is cut.** semantic-release has created the git tag and the GitHub release before Publish starts, so a failed suite leaves a version with no images. "Re-run failed jobs" repeats a flake, for the 7 days the digest artifacts last. Dispatching Publish on the tag builds the images from the start, also when Publish never ran; Release does nothing on a commit that is already released. A real failure needs a fix and the next release.
- **Only a release tag is published.** Publish refuses a commit without a tag for its version. The app names the devbase and skills images by its own version, and an untagged commit's version holds a `+`, which no image tag can.
- **Trivy scans amd64 only,** so a CVE in a package only the arm64 images carry goes unreported.

### Measurements

- **Volume.** 4.2 PRs merge a day, 27% of them Dependabot's (150 PRs, October and November 2026). E2E was requested on 6 of them.
- **Latency.** Median 9.9 min, 12.8 at p90, from a run's start to its last update (89 successful first runs of code PRs, 26 to 30 December 2026). On three of them Unit Tests took 7.5 to 9.4 min, Integration Tests 6.4 to 8.1, Container E2E 4.1 to 9.1 and Unit Tests (Pyodide) 3.8 to 4.8, so the longest job is usually Unit Tests and once was Container E2E on arm64.
- **Concurrency.** A code PR's run takes 16 jobs, 17 with E2E, and CodeQL and Dependency Review add theirs. All draw on the account's 20 concurrent jobs on the Free plan, along with parallel PRs.
- **Flakes.** 2 of the 31 heads with several runs had runs that disagreed on identical code.
- **`main`.** One failed push run in 100 commits.

## Best practice `[research]`

Sources under References.

- **Shape.** Well-run TypeScript monorepos (Vitest, Vite, Astro) keep one CI workflow: a change-detection job, path filtering inside the workflow, and an aggregator job as the one required check. Security linting and publishing live in workflows of their own.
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
   - **The label stays until removed.** While a PR that changes code carries `e2e`, every CI run on it includes E2E, and whoever added the label removes it. CI doesn't remove it: a removal can race a newer push's run reading the labels, and a rerun of a Dependabot run lacks the write access. Requests are rare ([Measurements](#measurements)), so the extra E2E runs are few.
   - **`e2e-request.yml`** runs on `labeled`. Its job runs only for the `e2e` label, in a concurrency group keyed on the PR and the label name, so a newer `e2e` request replaces a pending one; each re-reads the head, so nothing is lost. The job:
     - waits for the newest `pull_request` run on the head and never cancels it, since a cancel is asynchronous and races the rerun;
     - does nothing where another run will read the label itself (no run yet, the head moved), where the PR closed or lost the label, or where the run's newest attempt ran E2E;
     - reruns every job if the run passed. If the run failed, it reruns nothing and fails, so the failure gets investigated, not rerun away (R10). Its message says to push a fix or use "Re-run all jobs", since "Re-run failed jobs" keeps the earlier label read.
   - **Other labels,** Dependabot's included, run that workflow's skipped job and nothing in CI.
   - **Residuals.**
     - A request isn't a gate: until its rerun starts, the earlier green `Required Checks` stands, so whoever requests E2E waits for it before merging.
     - A failed request (an API error, the per-run rerun limit, a fork PR's read-only token) shows red but can't block the merge. The owner sees the red request.
2. **Shared setup.** `.github/actions/setup` (pnpm, Node, `pnpm install --frozen-lockfile`) replaces the steps CI's seven Node jobs, `container-e2e.yml` and `dependency-audit.yml` repeat.
3. **Unit tests split by project (R11).** `[confirmed]`
   - **Jobs.** Unit Tests runs the `unit` project (`pnpm test:unit`) and Unit Tests (Pyodide) the `unit-pyodide` project (`pnpm test:unit-pyodide`), the three files that boot Pyodide. `pnpm test` runs the two one after the other (`sequence.groupOrder`); as two jobs, the gate waits for the longer. Both are in the aggregator's `needs:` and allowed skips. A project added to `pnpm test` needs a job of its own.
   - **Reports.** Each job reports its own JUnit file and, on `main`, uploads coverage under the `unit` flag, which Codecov merges across uploads.
   - **Why not shards.** `--shard` splits by file, so a shard takes at least as long as its longest file. `unit-pyodide`'s three files run on 2 workers, `runner.register.test.ts` on one and the other two on the other, and the two sides take 2.5–4.5 min each on CI. The job can't beat that without splitting both sides' files or raising the worker cap. Sharding `unit` (the `blob` reporter and a merge job, Best practice → Speed) pays only when `unit` is the longer job.
4. **Workflow linting (R9).** A `workflows` job, gated on `.github/**` changes, runs actionlint and zizmor. Checkouts zizmor flags set `persist-credentials: false`. `actions.lock` follows once `gh actions-lock` reaches 1.0.
5. **Flake visibility (R10).** Every unit and integration JUnit report goes to Codecov Test Analytics, failed attempts included. A flagged test gets a todo entry and a root cause; nothing retries.
6. **Container E2E in the gate** `[confirmed]`.
   - Container E2E is a reusable workflow (`workflow_call`, plus `workflow_dispatch` for manual runs, since CI takes none). CI calls it on every push to `main` and every PR that changes code; it has no push or PR trigger and no path filter of its own. The skill-authoring suite, which runs there ([testing.md](testing.md#skill-authoring-integration-confirmed) → Skill-Authoring Integration), boots the whole server, so a narrower path list would miss changes that break it.
   - The calling job is in the aggregator's `needs:` and an allowed skip. It grants `contents: read` and `checks: write`, since a called workflow can't exceed its caller's permissions and CI's default is none. The called workflow sets no `concurrency`, so only CI's group cancels it. A called workflow gets no repository secrets unless its caller passes them, so the calling job passes the Docker Hub secrets by name, and Container E2E declares them under `workflow_call.secrets`.
   - **Both architectures.** It runs on an amd64 and an arm64 runner, each building the images natively, on every PR that changes code. A path filter would miss what breaks only on ARM: a dependency bump, a test image, the server code the suites boot.
   - **Cost.** Two jobs on every code PR, side by side and beside Unit Tests. With a cold build cache the arm64 job can be the run's longest ([Measurements](#measurements)).
7. **Dependabot.** No `labels: []` entries, which don't disable its labels. `[confirmed]`

## Not adopted `[proposed]`

- **Merge queue.** It needs an organization-owned repo. Moving cogmo to an organization changes the GHCR image path and the deploy pins. At this volume, with `main` this green, the push run on `main` and the release gate cover post-merge breakage.
- **Separate required workflows.** See Best practice → Path filters.
- **CI split into reusable workflows.** Only Container E2E (layout item 6) has a second caller, Publish. Publish already is a reusable workflow, called by Release.
- **Retries,** of jobs or tests (R10, Best practice → Flakes).
- **ChatOps `/e2e`.** See Best practice → On-demand jobs; a label plus a rerun avoids the risk.
- **Affected-only runs.** See Best practice → Speed.
- **Dependabot auto-merge.** Every merge needs the owner's approval.

## Rollout `[proposed]`

Layout items 1, 3, 6 and 7 are built. Left, one PR each, numbered as the layout items:

2. **Composite setup.** A pure refactor; check names don't change.
3. **Unit tests split by project.** Built; the gate still misses R11, so what to split next is open (Measurements).
4. **Workflow linting,** after fixing what zizmor reports on today's workflows.
5. **Flake visibility,** after confirming uploads work from Dependabot PRs, which get no repository secrets.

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

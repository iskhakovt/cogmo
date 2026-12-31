# Skills

A skill is a small Python program the agent wrote for a recurring task ("fetch the calendar and summarize it"), kept in git and run in a sandbox when the model calls it or its schedule comes round. This page says what a skill is, where it lives, how it is invoked and what it can reach. The rest has pages of its own:

| Page | Holds |
|-|-|
| [skills-runtime.md](skills-runtime.md) | the processes that run a skill: the wasm-tier boundary, the warm pool, state reset, dependencies |
| [skills-runs.md](skills-runs.md) | a run's state machine, failures, stuck runs, cron fires, scheduled results |
| [skills-egress.md](skills-egress.md) | secrets, the network allowlist, the egress proxy |
| [skills-deploy.md](skills-deploy.md) | register, its gates, checks and tests, risk tiers, the deploy lifecycle, the repo's toolchain, notifications |
| [skill-drafts.md](skill-drafts.md) | asking for a new skill in chat |
| [skills-authoring.md](skills-authoring.md) | the unbuilt rest of that: edits, the verify stage, reviewers, tiers without a human |

Dated records (changelogs, reviews) cite sections that were once on this page:

| Section | Now in |
|-|-|
| Deploy lifecycle | [skills-deploy.md](skills-deploy.md#deploy-lifecycle-confirmed) |
| Notifications and undo | [skills-deploy.md](skills-deploy.md#notifications-and-undo) |
| Register-time CPython checks | [skills-deploy.md](skills-deploy.md#register-time-cpython-checks-confirmed) |
| Register-time gates | [skills-deploy.md](skills-deploy.md#register-time-gates-confirmed) |
| The skills repo toolchain | [skills-deploy.md](skills-deploy.md#the-skills-repo-toolchain-confirmed) |
| Where the classifier runs | [skills-deploy.md → Register](skills-deploy.md#register-confirmed) |
| Per-state data | [skills-runs.md](skills-runs.md#per-state-data) |
| Run failures | [skills-runs.md](skills-runs.md#run-failures-confirmed) |
| Secret exposure and egress control | [skills-egress.md](skills-egress.md) |
| Security posture | [skills-runtime.md](skills-runtime.md#security-posture) |
| Verify stage | [skills-authoring.md](skills-authoring.md#verify-stage) |

## Language: Python `[confirmed]`

Models write Python better than TypeScript for script-shaped tasks, and the data libraries, vendor SDKs and agent tooling a skill reaches for are Python-first. TypeScript is revisited when something concrete needs it (host-registered typed tools, V8-isolate density).

## Execution: two tiers `[confirmed]`

The manifest's `tier` picks one of two sandboxes. There is no bare subprocess tier, and a middle tier would need a dispatcher and a state model of its own.

| | Wasm tier (Pyodide) | Container tier |
|-|-|-|
| For | glue code: HTTP through `ctx`, data transforms, plots, with no container boot | `subprocess`, native binaries, arbitrary wheels, vendor SDKs |
| Packages | the stdlib, Pyodide's [built list](https://pyodide.org/en/stable/usage/packages-in-pyodide.html) and pure-Python wheels | any wheel on the index |
| Network | none of its own: `ctx.http`, performed by the host. The stdlib's socket modules import and don't work, so register refuses them (`wasm-lint`) | through the [egress proxy](skills-egress.md#egress-proxy); the bridge network where the proxy is off |
| No | `subprocess`, `fork`, native binaries, real threads | |
| Cost | a child process per task | 1 to 2 s cold, 100 to 300 MB a worker; a first install per lockfile |
| Isolation | a permission-restricted child ([Wasm-tier boundary](skills-runtime.md#wasm-tier-boundary-confirmed)) | the coding sandbox's runtime ([sandbox.md → Runtime](sandbox.md#runtime-confirmed)), which the supported setup makes `runc` on a rootless daemon |

Vendor SDKs belong in the container tier: they use `httpx` or `requests` inside, which need sockets and can't be redirected through `ctx`.

**A microVM is deferred.** Firecracker's own kernel would answer a skill that escapes the namespaces the container tier rests on, at 128 MB of guest RAM an instance and a new toolchain. It is revisited if the trust boundary widens: a public library, third-party skills.

### Resource budgets

| Tier | Memory | Wall clock | CPU | Enforced by |
|-|-|-|-|-|
| wasm | 128 MiB of linear memory | 30 s | one thread | the `grow` hook raises `MemoryError` past the cap, with no hard ceiling behind it; an interrupt, then `SIGKILL` of the child's process group |
| container | 512 MB | 60 s | 1 share | the container's limits, 1,024 pids included; a skill that sets its own memory or CPU runs in a container of its own. The relay ends the task at the wall clock and the supervisor kills its processes |

`resources` in the manifest overrides them, up to `memory_mb` 2048, `wall_clock_s` 600 and `cpu_shares` 4. The wasm tier parses `cpu_shares` and ignores it.

## Skill storage `[confirmed]`

### Repo location

Skills live in a local bare git repo the user owns, at `COGMO_SKILLS_PATH` (`/var/lib/cogmo/skills` by default), with a remote that mirrors it. Boot creates the repo when it is missing and reconciles `HEAD` and the `pre-receive` hook each time, under the bootstrap lock.

- **The local repo is authoritative** for `register`. A filesystem `update-ref` is atomic and needs no forge client, so the one operation that must stay crisp isn't coupled to a provider. A failed push means "live here, the remote behind", which the next push repairs.
- **A remote is required**, for an off-host copy and as the base of a coding task's pull request. Any git URL works. Setup takes one of three choices: an existing remote, checked with `git ls-remote`; a private GitHub repo Cogmo creates; or skip, after which `delegate_coding({ repo: "skills" })` fails with a clear message until `cogmo migrate-skills-remote` runs. Opening a pull request knows only GitHub; another forge gets the pushed branch.
- **Not in Cogmo's repo**, where a fork would conflict on upstream pulls and could leak private workflows; not one shared repo; and not behind a git server of Cogmo's, since deploys go through `register`. No skills ship with Cogmo.

### Mirror state

The singleton `skills_repo_mirror` row says how the remote stands to local `main`, so a remote left behind shows in `/skills` and not only in a log.

| Transition | By | Guard |
|-|-|-|
| insert → `behind` | the boot that initialises the repo | no row |
| `synced`, `behind` → `behind`; `diverged` stays | a transaction that advances `main`, before its `update-ref`, so a conflict on the row retries it before `main` moves; and each reconcile tick and boot, which read `main` with the row locked | `local_sha` isn't already that sha |
| `behind`, `diverged` → `synced` | a push that lands, or a reconcile that finds the owner's forced push | the sha on the remote equals `local_sha`, read in the recording transaction |
| `behind` → `behind` | a push that fails `unreachable`, `auth` (the remote's hook or protection declining it included) or `timeout` | records `last_failure` |
| `behind` → `diverged` | a push `rejected` when the remote's `main` is not an ancestor of the local one | |
| `diverged` → `behind` | the reconcile, which then pushes | the remote's `main` is missing or an ancestor again |

`skills-mirror-reconcile` runs every 10 minutes and pushes when `behind`. A push and the read after a rejection give up after 60 s and never prompt.

**Repairing a diverged remote.** Only a write from outside diverges it: a push to it, or a rewind of local `main`. The owner checks what the remote holds (`git -C $COGMO_SKILLS_PATH ls-remote origin main`) and pushes over it with a lease on that sha: `git -C $COGMO_SKILLS_PATH push --force-with-lease=main:<sha> origin main`. The bare repo keeps no remote-tracking ref, so a lease without a sha is refused. The push needs an identity the remote's protection lets force-push `main`, or the rule lifted for it. `[proposed]` The owner is told once instead of finding it in `/skills`.

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| The process dies between `update-ref` and the push | `behind` | the next tick pushes |
| `update-ref` lands and the transaction fails | `main` ahead of `local_sha` | the next tick or boot marks it, so the remote mirrors `main` even while it holds a commit the database doesn't run. `[residual]` rewinding such a `main` by hand leaves the remote ahead: `diverged` until a forced push |
| A rejected push whose remote then can't be read | `behind` | nothing is recorded; the next tick pushes again |
| Two pushes at once | the newer in the end | the loser finds the remote an ancestor and records nothing. `[residual]` one that meets the winner's ref lock records a passing `auth` |
| A coding task opens its pull request before the tick pushes a commit the boot made | the remote behind | `[residual]` the diff shows the boot's commit; on a remote with no `main` GitHub refuses the base and the task fails `pr_validation_failed` |
| The remote stays unreachable | `behind`, `last_failure` set | local `main` and the database agree; the off-host copy lags |

### Repo invariants

- **Only Cogmo advances `main`**: `register`, and the commits it makes under the bootstrap lock, the [layout move](#moving-to-the-layout) and the [toolchain](skills-deploy.md#the-skills-repo-toolchain-confirmed), which deploy nothing. So "on `main`" means "classified and live". The exception is an `update-ref` whose transaction then failed ([Deploy lifecycle → Failure modes](skills-deploy.md#failure-modes)).
  - The remote's branch protection enforces it, with Cogmo's identity allowed to bypass. The operator configures it; Cogmo doesn't check it. `[residual]` Nothing intercepts git in a coding sandbox, so where the protection is missing, a push to the remote's `main` lands and shows as `diverged`.
  - The bare repo's `pre-receive` hook refuses a push to `main`, for a stray script or a typo. It is defence in depth: `register` writes the ref directly and never meets it.
- **No history rewrite under a deployed sha.** `skill_deploys.git_sha` names commits, and a rewrite would leave a live skill unreadable. The hook refuses a non-fast-forward update of any branch, though not a branch's deletion. The one force push of `main` is the repair above, which replaces only commits local `main` lacks.
- **Every move of `main` is a fast-forward**: a deploy fast-forwards the branch, and a rollback is a forward commit.
- **Signed commits** `[proposed]`: where the user signs, `register` would refuse an unsigned commit.

### Per-skill structure

```text
pyproject.toml, uv.lock, CLAUDE.md, .gitignore, .cogmo/    Cogmo's toolchain
skills/summarize-email/
  SKILL.md             the manifest, and when to use it
  skill.py             async def run(inputs, ctx)
  requirements.lock    hash-pinned, when there are dependencies
  test_skill.py        pytest, run at register
```

A directory per skill lets branches of different skills merge cleanly and makes a rollback a forward commit.

**Which skill a branch deploys.** `main..tip` may touch only those four files in one `skills/<name>/`, and that is the skill register deploys:

| The branch | Refused as |
|-|-|
| has a skill file at the repo root | `layout_violation` |
| touches another path or a second skill | `owned_paths` |
| has a `SKILL.md` whose `name` isn't the directory's | `skill_name_mismatch` |
| changes nothing: a repeat after an `update-ref` that landed and a commit that didn't | deploys the skill whose files differ from its live version's; none, `no_op` when one is live at the tip, else `nothing_to_register` |

<a id="moving-to-the-layout"></a>**The layout commit.** Skills once lived at the repo root. `migrateSkillsLayout`, a boot step under the bootstrap lock, moves every skill whose sha is on `main` to `skills/<name>/` in one commit (on an unborn `main`, an empty one, so `main` exists before any register) and records it in the singleton `skills_repo_layout`. A sha's files are read from `skills/<name>/` when that commit is its ancestor, else from the root, so older shas still run and can be rolled back to.

- **It finds its own commit again** after a crash between `update-ref` and the database's commit: the oldest commit on `main` that carries the `Cogmo-Layout: v1` trailer, Cogmo's committer identity (`Cogmo <skills@cogmo.invalid>`) and the expected tree. That is why register refuses an author's commit with that identity or a `Cogmo-` trailer (`layout_violation`). More than one passing commit among `main`'s merges fails the boot, naming them; the operator records the right one.
- **A row that no longer matches the repo** (recreated, or `main` deleted) is dropped and the move runs again. A skill whose sha is gone, or was registered on a deleted `main`, stays unreadable.
- **A skill on `main` with no files at the root** fails the boot, naming it: the repo and the database disagree, and only the operator can repair that.
- **Adopting a remote** treats a `main` that holds [only Cogmo's own commits](skills-deploy.md#the-skills-repo-toolchain-confirmed) as unborn. It fetches the remote's `main` to a side ref, drops the row, swaps `main` by compare-and-swap, and runs the move and the toolchain commit again. A crash anywhere leaves a state the boot's move resolves. Once local `main` holds a skill, an adopt only fast-forwards it: it is refused, `remote_diverged`, when local `main` has a commit the remote lacks. `[residual]` While the row is dropped, a running serve's register or run fails as unrecorded, until the move records it again.

### SKILL.md schema `[confirmed]`

`SkillManifestSchema` (`src/skills/types.ts`) is the one definition of the frontmatter, and every consumer reads what `parseManifest` returns. It is a superset of Anthropic's SKILL.md: a file with only `name` and `description` fails for want of `tier`, but shared fields mean the same, and an Anthropic loader ignores the rest.

```yaml
---
name: send-morning-digest
description: >
  Send a one-paragraph summary of the user's unread email. Runs daily at 09:00.
tier: container                    # wasm | container
isolation: subinterpreter          # container tier only; or recycle: the worker is retired after the task

triggers: [manual, cron]           # default: manual. `event` parses, and nothing fires it
schedule: "0 9 * * *"              # required with cron

dependencies:                      # exact pins only
  - httpx==0.27.0

effects: [reads_user_data, sends_message]   # SKILL_EFFECTS; drives the risk tier
secrets:
  - name: telegram_bot_token
    binding:                       # the egress proxy writes the value there and nowhere else
      destination: "https://api.telegram.org/*"
      location: path               # or header, or query
      path: "/bot{{value}}/*"
  - signing_key                    # raw: the skill gets the value

network:                           # absent: ctx.http reaches nothing
  allow: [api.telegram.org, "feeds.example.com:8443"]

resources: { memory_mb: 512, wall_clock_s: 60, cpu_shares: 1 }
cost_per_call_usd: 0.001           # declared, not measured
budget: { daily_usd: 0.50, monthly_usd: 10.00, per_invocation_usd_cap: 0.05 }   # shown on a draft's card; nothing enforces it
---

# Send Morning Digest

When to use it, and what it does, in prose.
```

- **`inputs` and `outputs`** come from `skill.py`'s pydantic models ([Contracts](#contracts-confirmed)). A skill with no `Input` model declares `inputs` here, as an object schema, since tool-call APIs take only objects.
- **A binding** names its `destination` and one `location`: `header`, with the whole header the skill sends (not one of the connection's own); `query`, with a parameter whose whole value it is; or `path`, with segments that are literals or `*`, exactly one holding `{{value}}`. One that names no location leaves the secret raw, unless its older `substitute: "header:<template>"` and its destination together form a valid header binding, which is then enforced. Never a body: a credential that must travel there stays raw. `exchange: oauth_refresh` is `[proposed]` and doesn't parse ([skills-egress.md](skills-egress.md#oauth-refresh-proposed)).

## Invocation `[confirmed]`

| Trigger | How it runs |
|-|-|
| The model calls the skill's tool | inside the call's `toolCall` activity; the result is the tool's result |
| Its schedule | [skills-runs.md → Cron fires](skills-runs.md#cron-fires-confirmed); what it returns is [sent to its user](skills-runs.md#scheduled-results-confirmed) |
| `cogmo skills run` | directly, with no idempotency key |

An event trigger is future work.

### Run-as identity `[confirmed]`

Every run acts for a user: `ctx.user()` returns them, and `ctx.memory` and `ctx.files` go through a `Service` scoped to them. `ctx.memory` gets what the agent's own memory tools get: the profile's scope, the exclusion of restricted classes, and writes staged in `pending_memories` for the Observer, which drains them at that user's next idle conversation. So a user who rarely chats sees a scheduled skill's writes late.

| Trigger | Runs as |
|-|-|
| the model's tool | the turn's user and profile |
| `cogmo skills run` | the installation's owner, with the default profile |
| its schedule | `skills.run_as_user_id` and `run_as_profile_id` |

The schedule's identity is set iff the schedule is live. Whoever puts a schedule live is who it runs as, and each deploy or `/enable` writes it afresh, so code never runs as whoever vouched for the code before it:

| Put live by | User | Profile |
|-|-|-|
| `register_skill`, or a coding task's auto-register | the requesting conversation's user | that conversation's |
| an approval tap, or `/enable` | who tapped | that of the conversation the chat's session points at, when it is theirs; else the default |
| the CLI, or a task with no conversation | the owner | the default |

The approval card shows the schedule and says it will run as whoever approves; `/enable` answers the same.

### One tool per skill

Each skill is its own entry in the model's tool list: `name`, `description` and `inputs`. There is no generic `invoke_skill`, so the model sees what each does. The list is rebuilt every turn (`SkillRunner.listToolDefs`), so a new, disabled or rolled-back skill shows at the next one. The output reaches the model as JSON, enveloped as [content from outside](agents.md#security-content-from-outside-confirmed).

**Discovery** is progressive disclosure: a name and one line per skill, about 50 tokens each. `[proposed]` The full `SKILL.md` body once a skill is picked. Past about 100 skills, or 5k tokens of tool list, or when selection accuracy drops, a `search_skills(query)` tool over embedded descriptions.

### Operator commands

| Command | Does |
|-|-|
| `/skills` | every skill with its tier, risk tier and sha; pending deploys; the remote's state; open [drafts](skill-drafts.md). `/skills abandon <name>` ends a draft |
| `/disable <skill>`, `/enable <skill>` | stops new runs and lets running ones finish; `/enable` is refused when no deploy ever went live at the skill's sha |
| the notification's buttons, `cogmo skills rollback` | [Roll back](skills-deploy.md#notifications-and-undo), Disable |

## Host context (`ctx`) `[confirmed]`

`run`'s second argument. Each method is an RPC to the host over the channel that sent the task: the container tier's pipe, the wasm tier's worker port. It mirrors the TypeScript `Service` in-process tools use. Every call is checked against the manifest, performed, recorded and answered, or raises `CtxError` with a `kind`.

| Method | Purpose |
|-|-|
| `ctx.secrets.get(name)` | a declared secret's value, or its placeholder ([skills-egress.md](skills-egress.md#secrets-pull-model-confirmed)) |
| `ctx.memory.recall(query, …)` | search the user's memory, in the profile's scope |
| `ctx.memory.remember(content, …)` | stage a fact for the Observer (`source = 'skill'`); the skill's name and tags reach it as context, not as memory tags |
| `ctx.files.read(path)`, `write(path, content)`, `list(prefix)` | the [workspace](#file-workspace) |
| `ctx.http.request(method, url, …)`, `get`, `post` | HTTP performed by the host |
| `ctx.now()`, `ctx.user()` | the time; the user's id and the deployment's timezone |
| `ctx.run()` | `{ id, key }`, with no host call. `key` is the invocation's logical key (the tool call's or the cron fire's, else the run id). Sent as `Idempotency-Key` on an external write, it keeps a repeat from acting twice where the destination honours it |
| `ctx.log.info(msg, **fields)` | a line in Cogmo's log, tagged with the run and skill, which the skill can't overwrite |

A run under a [private profile](agents.md#private-profiles-confirmed) is refused `ctx.memory.remember` and `ctx.files.write`, which other profiles read.

**`ctx.http`** returns `{ status, headers, body }`, a 4xx or 5xx included. `http` and `https` only, 5 MiB, timed out just under the skill's whole wall clock, so a hang early in the run stays catchable. `[residual]` A request made late can end with its worker instead (`todo.md`). A redirect comes back as a value, so the next hop is a call checked again. The destination must be in `network.allow`; without that block `ctx.http` reaches nothing, though with the proxy off a container's own clients still have the bridge network. One that resolves to a non-public address is refused (`isBlockedAddress`). Through the [egress proxy](skills-egress.md#egress-proxy) the connection goes only to the checked address. `[residual]` Without the proxy the name is resolved again, so DNS rebinding between the check and the connection is open.

**Records.** A `skill_context_calls` row holds a secret's name, a file's path or a request's origin, never a value; memory calls record no target. A request the proxy recorded is in `skill_egress` instead. `[residual]` A row that can't be written is only logged, for a secret too; failing closed there is planned with S12.

| Not built | |
|-|-|
| `ctx.attachments.upload`, `download` | binary output through `AttachmentStore` |
| `ctx.llm.complete` | Cogmo's provider routing, metered per run |
| `ctx.notify(channel, message)` | a message to the run's user |
| `ctx.files.delete` | with the POSIX shim, below |
| `ctx.metrics.*`, `ctx.schedule`, `ctx.skills.invoke` | deferred: the log is enough at this scale, schedules are in `SKILL.md`, and skills don't call each other |

### File workspace

`ctx.files` is the S3-backed store the agent's own file tools use, so the model and skills see one workspace. It is deployment-wide: every skill with a file effect shares it. A per-user prefix is designed, not built (`todo.md`). It holds UTF-8 text.

- `write` creates a file, or overwrites one that was read first, whole, and hasn't changed since; any other overwrite is refused (`write_failed`). A run outside a conversation starts with nothing read, so a scheduled skill reads its file before every overwrite; one called in a chat shares the conversation's reads. There is no append and no lock: two writes between the check and the put still race.
- `read` returns at most 100,000 characters, as the agent's `read_file` does. A longer file comes back cut, with a line saying so in the text, and a write to it in that run is then refused. A skill that parses a large file must expect that line.

#### Per-tier POSIX shim — stage + reconcile `[proposed]`

`/files` would hold the workspace as real files, so `open()` and `pandas.read_csv` work. The host stages the prefix before the task and reconciles after it: what changed by content hash is written, what is missing is deleted.

| | |
|-|-|
| Substrate | wasm: Pyodide's MEMFS. Container: a per-task directory the relay owns. One host-side loop over a `TierFs` interface |
| Per task, never per container | a warm worker serves many skills |
| Within a task | POSIX and the RPC don't see each other's writes; a skill picks one per file |
| Across tasks | a later task sees an earlier one's reconcile; of two at once the last wins, a deletion included. An etag check can be added later |
| Cost | the whole workspace per task; past a few hundred MB, only a declared prefix |
| Undecided | whether a failed task's writes publish; a reconcile that fails halfway; a worker that dies before it |
| Why not a live mount | FUSE needs `CAP_SYS_ADMIN` and S3 credentials in the container |

### Inter-skill composition

Not in v1. The agent composes skills by calling one and then another; shared state is in `ctx.files` and `ctx.memory`. A `ctx.skills.invoke` would go through the host: a task of its own under the callee's secrets, the intersection of both permissions, a recursion cap and an audit row. Importing another skill is refused, since it breaks permission scoping; shared pure helpers belong in a pinned package.

## Contracts `[confirmed]`

Each contract has one source. Every other copy is generated and checked in CI.

```python
from pydantic import BaseModel
from cogmo_ctx import Ctx, SkillError

class Input(BaseModel):
    since: datetime | None = None

class Output(BaseModel):
    summary: str

async def run(inputs: Input, ctx: Ctx) -> Output: ...
```

**Inputs and outputs: pydantic in `skill.py`.** At register the skill is imported in its own tier's runtime, with no network, and the models' JSON Schemas become `skills.inputs` (the tool's schema and the host's ajv check) and `skills.outputs`. `Input` is described in validation mode, by alias unless the model says otherwise; `Output` in serialization mode, by field name unless it says otherwise.

- Each deploy keeps its schemas, so approve and rollback run no skill code. A rollback target from before schemas were recorded uses its frontmatter's; with neither it is refused, `schemas_unknown`.
- A skill that doesn't import, or whose `Input` isn't an object, is `schema_import_failed`; an import that could not run is `schema_import_unavailable`. Both reject the register. `[residual]` A timeout reads as the second even when the skill's own module code ran too long.
- A schema has one source: frontmatter `inputs` beside an `Input` model is refused (`inputs_declared_twice`), as is `outputs`. With neither model nor `inputs` it is `missing_inputs`. Without a shared venv volume a skill with dependencies is refused before its import (`registrar_unavailable`) wherever a sandbox is configured. With no sandbox a container skill isn't imported: its frontmatter's `inputs` are required, and a model beside them goes unseen.
- **The runner validates again** with the models: pydantic applies defaults and formats, so a cron fire's `{}` works, and what it refuses is `input_invalid` before `run` starts. An output the model refuses, or that its JSON would change, is `output_invalid`.
- `[residual]` ajv reads draft-07 and ignores the `prefixItems` of a fixed tuple, so the model refuses such inputs instead. A nested model whose alias settings differ from its root's is described under the root's. An output Python can't dump for comparison (a set of frozen models) isn't compared.

**pydantic belongs to the runtime.** Both tiers have the version Pyodide builds in, since Pyodide loads only its own `pydantic-core` (`RUNTIME_PACKAGES`, tested against Pyodide's lockfile). A lockfile that pins another, or one of pydantic's requirements below its floor, is `runtime_package_conflict` at register and approve. Rollback doesn't check: a container runs an old version with its own copy, while on the wasm tier its packages must still fit the installed Pyodide. Declaring the runtime's `pydantic` resolves around a dependency that would bring another; `[residual]` a skill whose dependency caps one of pydantic's requirements below its floor can't register, whether or not it imports pydantic.

**`ctx`: one package, `cogmo_ctx`** (`packages/skills-runtime/src/cogmo_ctx/`), installed in the image and embedded in the wasm child. It calls through each tier's `Bridge`. Its types come from `src/skills/ctx-contract.ts`, the Zod source the host validates against: `pnpm --filter cogmo codegen:ctx` writes `_contract.py` and `worker-protocol.schema.json`, and tests on both sides fail on a stale or mismatched frame. `Ctx` itself is written by hand, since its Python surface isn't the wire's. `SkillError(kind, message, retryable=False)` is a skill's expected failure.

## Cost `[proposed]`

Built: `skill_runs.resource_usage` has the wall clock, counted from the row's insert, so with the wait for a worker and an install, and the peak memory for a container-tier task that reported its own end. It is null on the wasm tier, where `getrusage` counts the process, and on any result the host made.

Not built: metering `ctx.llm`, and any budget. `budget` and `cost_per_call_usd` parse and are shown on a draft's approval card, and nothing enforces them; enforcement is designed with `ctx.llm`, the first metered surface. A vendor SDK called from skill code stays invisible to Cogmo.

## Observability `[proposed]`

The rows exist; the commands and pages that read them don't (S12, `todo.md`):

| Question | Source |
|-|-|
| What did it do, as whom, at which version | `skill_runs` |
| Which hosts, verbs and how much data | `skill_egress` |
| Which secrets, and where they went | `skill_context_calls`, `skill_egress.bindings` |
| What it wrote | `skill_context_calls` for memory and files, `skill_egress` for requests |
| How it got here | `skill_deploys` with its `classifier_log`, `skill_drafts` |
| Why a fire didn't run | the tombstone's `skip_reason`; later [`skill_cron_fires`](skills-runs.md#fires-as-rows-proposed) |

Planned: `cogmo skills runs <name>`, `run-log <runId>`, `activity <name>`, `drafts`; the same reads on the web UI's Skills page; drafts' buttons in `/skills`.

## Data model `[confirmed]`

`src/skills/store/schema.ts` is the source of truth. Every table has `id` (UUIDv7) and `created_at`; every JSONB column a Zod schema in `types.ts`. `skill_drafts`: [skill-drafts.md → Table](skill-drafts.md#table). Tables not built: [skills-authoring.md → Tables](skills-authoring.md#tables).

```sql
skills (                          -- derived from git; written in the deploy's transaction
  name TEXT UNIQUE, tier, risk_tier, effects JSONB,
  schedule TEXT,                  -- nullable: null = not scheduled
  next_run_at, last_fired_at,     -- nullable: next_run_at set iff schedule is; last_fired_at null until the first fire
  run_as_user_id, run_as_profile_id,   -- nullable: set iff schedule is set and the row enabled
  git_sha TEXT,                   -- the live version, a disabled skill's last one included; else a first deploy still pending or denied
  lockfile_hash TEXT,             -- nullable: null with no dependencies; keys the venv cache
  inputs JSONB, outputs JSONB,    -- outputs nullable: a side-effect-only skill
  disabled BOOLEAN
)
skill_deploys (                   -- states: skills-deploy.md → Deploy lifecycle
  skill_id, git_sha,
  prior_git_sha,                  -- nullable: the live version it replaces
  risk_tier, status,              -- pending_approval | denied | live | rolled_back
  approved_by,                    -- nullable: the identity that approved; only on 'live'
  classifier_log JSONB,           -- reasons, declared_network, capabilities, toolchain_version, suppressions, tests
  schemas JSONB,                  -- nullable: null only on old rows
  restores_git_sha,               -- nullable: a rollback's target; set iff rolled_back. On old rows, their own git_sha
  reviewed_git_sha,               -- nullable: null on rows of a release without it; nothing reads it yet
  resolved_at                     -- nullable: set iff terminal
)
skill_runs (                      -- states: skills-runs.md → Per-state data
  skill_id, trigger, inputs JSONB, status, output JSONB, error TEXT,
  error_kind,                     -- nullable: set iff error is
  skip_reason,                    -- nullable: set iff error_kind = 'fire_skipped'
  resource_usage JSONB, idempotency_key TEXT UNIQUE, recovery_point,
  deadline_at,                    -- nullable: written at dispatch
  git_sha, run_as_user_id, run_as_profile_id,   -- nullable together: old rows and skip tombstones
  shadow BOOLEAN,                 -- false until shadow fires exist
  finished_at
)
skill_run_messages (              -- skills-runs.md → Scheduled results
  run_id UNIQUE, status,          -- sending | sent | failed | skipped
  reason,                         -- nullable: set iff failed or skipped
  conversation_id, text,          -- nullable: null iff skipped
  shown_message_id                -- nullable: the user row whose turn context carried it
)
skill_context_calls (run_id, method,
  target,                         -- nullable: a secret's name, a path or an origin. Never a value
  ok, error)
skill_egress (                    -- skills-egress.md → Audit
  run_id, register_session_id,    -- exactly one is set
  credential_class,               -- run | populate | verify_install | verify_code
  method, origin, path,           -- never the query string
  request_bytes, response_bytes, status,
  outcome,                        -- pending | forwarded | shadowed | denied | failed
  failure_reason,                 -- nullable: set iff denied or failed
  bindings JSONB                  -- nullable: what became of each bound secret the request named
)
skill_register_sessions (skill_name, tip_sha, phase, expires_at)   -- a register's credentials
egress_ca_generations (generation UNIQUE, status, secret_name)     -- at most one active and one retiring
skills_repo_mirror (singleton, status, local_sha, pushed_sha, last_failure)
skills_repo_layout (singleton, layout_commit_sha)

-- owned by src/serve/store/, referenced by skills and sandbox
serve_instances ()                -- one per process that built a sandbox client or serves; every per-process record keys on it
serve_heartbeats (instance_id UNIQUE, egress_listener, failure, heartbeat_at)
```

## Decisions

A decision whose reason is in the section that specifies it is not repeated here. Runs: [skills-runs.md → Decisions](skills-runs.md#decisions). The egress proxy: [skills-egress.md → Rejected](skills-egress.md#rejected).

| Decision | Choice | Why |
|-|-|-|
| Who reads a skill's code | Nobody has to: risk tiers say what may go live by itself, the owner approves permissions | the owner reads purpose, effects, secrets, hosts and schedule, which they can judge; gates are deterministic where prompts are advisory |
| The classifier runs in `register`, on a branch | not in a watcher or a pre-commit hook | a branch is not a deploy; register is atomic, synchronous and authoritative |
| A refusal reaches the author through a dry run of register itself | up to two fix passes, each a fresh session | register's code on register's input can't drift, as a copy of the checks in the sandbox would |
| A draft's lifecycle | its own row, driven by one workflow that reads it each pass | **a chain of short workflows** needs a claim, an event and a waiter per hop. **Pipeline stages** run a model turn on the conversation's lane and refuse coding delegation |
| A tap on a draft | a Postgres transition that owes a wake | it works while Temporal is down, and the row's guard decides every race. **A signal** can't tell the tapper the outcome, and dies with a lost Temporal. **An Update** waits for a worker |
| What a skill may share | an isolated task; `auto` for the container tier waits on it `[proposed]` | skills are written by a model and possibly injected, so isolation rests on the sandbox and not on review |
| A venv per lockfile, not an image per skill, and not `pip --target` | shared by lockfile hash | an image per skill loses the warm pool; `--target` has namespace collisions ([pip #10629](https://github.com/pypa/pip/issues/10629)), inert `.pth` files and no console scripts |
| Source distributions | refused (`--only-binary=:all:`) | they run code at install and need a build toolchain |
| Traffic that isn't HTTP | no route, where the proxy runs | the proxy speaks HTTP/1.1; a skill that needs SMTP or a database protocol doesn't run |
| Secrets | the encrypted `secrets` table, pulled by name | no external vault at this scale |

## Open questions

- **Risk thresholds** between `notify` and `approve` are a first pass; adjust on false positives and incidents.
- **Pool sizing**: the [starting values](skills-runtime.md#sizing-confirmed) await a real workload.
- **C extensions that break under forked tasks** need `isolation: recycle`; if many do, flip the default.
- **When to add `search_skills`**: measure tool-list tokens first.

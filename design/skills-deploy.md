# Skill checks and deploys

How a branch in the skills repo becomes a live skill: what `register` checks, the risk tier that decides who is asked, the deploy's state machine, and how the owner is told and undoes it. What a skill is, and where the repo lives: [skills.md](skills.md). Who writes the branch: [skill-drafts.md](skill-drafts.md) and [coding-delegation.md](coding-delegation.md). Reviewers standing in for the owner's tap, not built yet: [skills-authoring.md](skills-authoring.md).

## Register `[confirmed]`

Commits land on a feature branch, and `register` is the only path that puts one on `main`. Cogmo doesn't watch or poll the repo. Three callers run it: the auto-register of a finished coding task, a draft's register, and by hand `register_skill` or `cogmo skills register <branch>`.

<a id="where-the-classifier-runs"></a>In the order the checks run:

| Step | Where | What it checks |
|-|-|-|
| 1. Fast-forward | before the transaction, and again before `update-ref` | `main` is an ancestor of the tip, else `non_fast_forward`: the author merges `main` and registers again |
| 2. Read | before | the one skill the branch changes ([Per-skill structure](skills.md#per-skill-structure)), its files and its manifest |
| 3. Gates and classifier | before, on the host | the [register-time gates](#register-time-gates-confirmed), then the [classifier](#classifier) |
| 4. Lockfile | before, in a sandbox | the committed `requirements.lock` equals a fresh compile ([Lockfile](skills-runtime.md#lockfile)); a wasm-tier skill's packages exist for Pyodide (`pyodide-compat.ts`) |
| 5. CPython checks, schemas, tests | before, each in a session of its own, but for a wasm-tier skill's schemas, which its Pyodide child reads | [CPython checks](#register-time-cpython-checks-confirmed); the schemas of the skill's models, compiled with ajv ([Contracts](skills.md#contracts-confirmed)); the [tests](#register-time-tests-confirmed) |
| 6. Draft | in the transaction | another register of a skill with an open draft is `draft_open` |
| 7. No-op | in the transaction | the tip is already an enabled skill's live sha: `no_op`, nothing written |
| 8. Pending | in the transaction | a deploy of the skill awaits approval: `pending_deploy_exists` |
| 9. Writes | in the transaction | by tier ([Deploy lifecycle](#deploy-lifecycle-confirmed)) |

A rejection writes nothing. The transaction holds `pg_advisory_xact_lock(hashtext("skill_register:" + name))`, which queues registers of one name but does not refresh the queued one's snapshot, so it is not a guard ([store-pattern](../.agents/rules/store-pattern.md)).

A draft's register takes the draft row's guarded update as its first write, so a draft that has moved writes nothing, and its deploy always waits for approval (`no_review_panel`). A create whose name went live meanwhile is `skill_exists`. `[proposed]` A draft that edits a live skill also checks its base ([skills-authoring.md](skills-authoring.md#editing-a-live-skill)).

**Cancelling.** `register`'s `signal` is honoured until the deploy transaction starts: it is checked at the start and just before the transaction, and it ends the sandbox sessions. Work that takes no signal (local git, the classifier, PyPI lookups) runs to its end first. After that an abort kills only the mirror push, and the result stands. A coding task's auto-register has a 300 s deadline.

`SkillRunner` (`src/skills/runner.ts`) is the public interface. A call that can put a schedule live takes a `SkillDeployOrigin`, which decides who the schedule runs as ([Run-as identity](skills.md#run-as-identity-confirmed)).

### Dry run

`checkRegisterDryRun` runs steps 1 to 5 on a sha and writes nothing but what the sessions and caches write. A skills-repo coding task runs it on its pushed tip before its PR opens, and a new refusal goes to a fresh execute session while a fix pass is left ([coding-delegation.md → Skills-repo pre-submit](coding-delegation.md#skills-repo-pre-submit-confirmed)).

| Verdict | Meaning |
|-|-|
| `passed` | |
| `refused` | a terminal rejection: something in the tip must change |
| `stale_base` | `main` is not an ancestor of the tip |
| `unavailable` | a check could not run |

A draft's dry run and register also compare the manifest with the spec the owner approved (`spec_drift`, [skill-drafts.md](skill-drafts.md)).

### Rejections

`RegisterResult`'s rejection is `errors: readonly string[]`, whose strings begin with a code. Approve and rollback flatten theirs into it too, so a caller can't tell a failure that is terminal for the tip from one that only pauses it, except by prefix.

`[proposed]` (`todo.md`) A sealed `RegisterRejection` union replaces it:

| Class | Kinds |
|-|-|
| Terminal for the tip | `manifest_invalid`, `lint_failed`, `tests_failed`, `classifier_rejected`, `lockfile_invalid`, `wasm_incompatible_dependency`, `wasm_dependency_unavailable`, `schema_import_failed`, `runtime_package_conflict`, `spec_drift`, `non_fast_forward`, `layout_violation`, `owned_paths`, `skill_name_mismatch`, `nothing_to_register`, `blocked`, `risk_rule` |
| Approve and rollback | `deploy_not_found`, `deploy_not_pending`, `skill_not_found`, `main_moved`, `schemas_unknown` |
| Pausing: nothing is wrong with the tip | `concurrent_first_deploy`, `schema_import_unavailable`, `pending_deploy_exists`, `registrar_unavailable` (`index`, `sandbox`, `parser`), `draft_open`, `draft_moved` |
| Ends the draft: no change to the tip can fix it | `spec_approval_owed`, `base_moved` |

<a id="first-deploy-race"></a>**The first-deploy race** `[proposed]`. Two first deploys of one name both insert a `skills` row, and the loser's insert raises `23505`, which today is a throw the operator repeats. Register is to retry once in a fresh transaction, which meets the skill as an edit, and to return the pausing `concurrent_first_deploy` only when that loses too.

## Risk tiering & auto-apply `[confirmed]`

Each deploy gets a tier from its manifest and a static read of its code. The tier decides whether Cogmo merges and says so, or waits for a tap.

### Tiers

| Tier | Matches when | Action |
|-|-|-|
| **Approve** | First match: a dependency on the approve list; an effect in `APPROVE_GATING_EFFECTS` (`deletes_external`, `sends_email`, `sends_message`, `posts_public`, `financial`, `spawns_subprocess`, `writes_filesystem`); tier `container`; **any secret together with a `network:` block**; three or more secrets | `main` is untouched. The requester gets Approve and Deny, and `main` moves only on Approve |
| **Notify** | A dependency on neither list; any other declared or detected effect; a `network:` block without secrets | `main` is fast-forwarded at once. The requester gets the notification with Disable |
| **Auto** | Everything else: tier `wasm`, no effect, no `network:`, at most two secrets, every dependency on the allowlist | `main` is fast-forwarded at once, with no message |

- **Secrets with a network** is its own trigger because it answers "can this skill read a credential and also reach somewhere to send it". The count (`APPROVE_SECRETS_THRESHOLD`) answers how broad the permissions are.
- **`auto` is capped at `notify`** while `reviewPanel` is false, which it is in every build today (`no_review_panel`): no deploy goes live unannounced, unless its register has no conversation to tell, when only `/skills` lists it. The [Wasm-tier boundary](skills-runtime.md#wasm-tier-boundary-confirmed) has the same cap where it is missing (`wasm_unhardened`).
- **Residual:** a `notify` deploy goes live with nobody having read it, and a skill with an unbound secret holds its plaintext ([skills-egress.md](skills-egress.md#secrets-pull-model-confirmed)).
- The tiers that let reviewers replace the tap: [skills-authoring.md → Risk tiers without a human](skills-authoring.md#risk-tiers-without-a-human).

### Classifier

`computeRiskTier` is deterministic. It reads the declared effects, the number of the declared secrets (it logs their names, and reads no binding), the dependencies, whether there is a `network:` block, the tier, the capability flags, and what the static pass found. The result and every reason that applies go to `skill_deploys.classifier_log`; a draft's deploy is raised to `approve`. `skills.risk_tier` takes it from a first deploy at once and from a redeploy when that goes live, so a pending redeploy leaves the live skill's tier as it was.

**The static pass** walks the tree-sitter parse of `skill.py` (the WASM build, so no native build step) for imports and calls that show an effect: `subprocess`, `smtplib`, `stripe`, `os.remove`, `open(…, "w")`, and calls on `ctx`. The rules are data in `ast-rules.ts`; one of an existing shape is one row.

- **An undeclared effect rejects** when it is in `REJECT_ON_UNDECLARED`. The author must declare it.
- `ctx.memory.*` and `ctx.files.*` calls detect the effect the `ctx` handler requires of each, so register refuses what the run would refuse with `missing_effect`.
- **A `ctx.http` [write request](#write-requests)** in a skill that declares no acting effect is detected as `writes_user_data`. That raises the tier and rejects nothing.
- **At rollback**, an effect only the `ctx` rules detected never rejects, so the way back to a version that worked stays open.

**It catches drift; it is not a boundary.** `getattr(__import__("os"), "system")(…)`, an aliased module or an SDK no rule covers passes. It keeps `effects:` in step with what the code visibly does. The boundaries are the tier's isolation and the egress allowlist.

**When it can't run.** At register a throw from the parser or a walk is the pausing `registrar_unavailable` (`parser`): register deploys no code it couldn't read. At rollback it falls back to `classifyManifestStub`, which reads declarations only and never returns `auto` (`classifier_fallback`); `classifier_version` marks it.

A change to any rule, gate or the grammar bumps `AST_CLASSIFIER_VERSION`, so `classifier_log` names the rules a deploy met.

### Reasons

`SKILL_RISK_REASONS` (`src/skills/risk-reasons.ts`) is the one list. Today's table raises:

| Reason | Tier | Raised when |
|-|-|-|
| `container_tier` | `approve` | tier `container` |
| `approve_gating_effect` | `approve` | an effect in `APPROVE_GATING_EFFECTS` |
| `secrets_with_network` | `approve` | any secret with a `network:` block |
| `secret_breadth` | `approve` | three or more secrets |
| `sensitive_dependency` | `approve` | a dependency on the approve list |
| `unlisted_dependency` | `notify` | a dependency on neither list |
| `declared_effect` | `notify` | any other declared or detected effect |
| `network_declared` | `notify` | a `network:` block without secrets |
| `no_review_panel` | cap; a draft's `approve` | no reviewer stands in for the tap |
| `wasm_unhardened` | cap | a build without the wasm-tier boundary |
| `classifier_fallback` | cap | the declarations-only stub ran, and would have said `auto` |

The list also holds the reasons of the unbuilt rules, `raw_secret` among them. `ClassifierLogSchema` reads the older names some rows hold (`tier1_unhardened`, `tier2_unenforced`, `tier2_shared_worker`, `tier1Hardened`, `tier1MemoryBounded`) as the current ones.

**Capability flags** (`capabilities.ts`) say what this deployment enforces; the classifier reads them and never inspects the build.

| Flag | True when | Read by a rule |
|-|-|-|
| `wasmHardened` | the build has the wasm-tier boundary (it does) | the cap |
| `reviewPanel` | never, today | the cap |
| `bindingsSubstituted` | `COGMO_SKILLS_EGRESS_DIR` is set | no, recorded |
| `egressListener` | the proxy is listening ([Listener state](skills-egress.md#listener-state)) | no, recorded |
| `wasmMemoryBounded` | never, today: a per-child cgroup exists | no, recorded |

## Deploy lifecycle `[confirmed]`

The unit is a `skill_deploys` row; `status` is `skill_deploy_status`. `live` means the deploy went live, not that it is current. While a deploy of an enabled skill waits, its `skills` row keeps the live sha, so the live version keeps running. A first deploy's `skills` row is inserted disabled at the pending sha and stays there if it is denied.

```
register (auto, notify) ──────────────────────────────▶ live
register (approve) ──▶ pending_approval ──approve──▶ live
                                        ├──deny────▶ denied
                                        └──supersede──▶ superseded   [proposed]
rollback ─────────────────────────────────────────────▶ rolled_back  (a new row; the one it replaces keeps `live`)
register (blocked tier) ──────────────────────────────▶ blocked      [proposed]
```

| Transition | Guard | Writes, in order, in one transaction | Outcome |
|-|-|-|-|
| `register` → `live` | no `pending_approval` row for the skill, in the snapshot; `main` fast-forwards | `skills` at the tip, with its schemas; the row; `update-ref main` | `live`, `no_op`, `rejected`; a moved `main` rolls back as `non_fast_forward` |
| `register` → `pending_approval` | no `pending_approval` row, in the snapshot | a first deploy's `skills` row, disabled; the row, with its schemas | `pending_approval` |
| `approve`: `pending_approval` → `live` | `UPDATE … WHERE id = $1 AND status = 'pending_approval'`, the first write; `main` fast-forwards to the sha | the row (`approved_by`, `resolved_at`); `skills` at its sha, enabled; an open draft's wake; `update-ref main` | `live`; `deploy_not_found`, `deploy_not_pending`; a moved `main` is `non_fast_forward_at_approve_time` |
| `deny`: `pending_approval` → `denied` | the same guarded UPDATE | the row; an open draft's wake | `transitioned`, `not_found`, `not_pending` with the status |
| `rollback` → `rolled_back` | `main` unchanged since the read; for the Roll back button, the deploy's sha still live | before the transaction, a restoring commit. Then `skills` at it, the target's manifest and schemas; the row, with `restores_git_sha`; `update-ref main` | `live`, `no_op`, `main_moved`, `live_version_moved` |

- `update-ref` is a compare-and-swap inside the transaction (`applyFilesystem`), the last thing before the commit. After the commit, best-effort: delete a registered branch, then push to the mirror.
- **A rollback is a forward commit.** The restoring commit is `main` with `skills/<name>/` replaced by the target's files, under Cogmo's identity with a `Cogmo-Restores` trailer. No other skill's files move, and every push of `main` stays a plain one. It needs no prior `live` row and ignores a pending deploy: it is the owner's override. A target that never had one supplies its schemas from its frontmatter. When `main` already holds the target's files, no commit is made. `restores_git_sha` names the commit whose files run, followed back through earlier rollbacks.
- **Approve runs no gate, check or test** beyond the lockfile compile and the fast-forward. Register judged the same sha, and the owner's tap was on that verdict. The compile has 240 s; past it, approve rejects as `requirements_lock_transport_failed` and the deploy stays pending. **Rollback runs none** except the classifier: a gate added since must not put a working version out of reach.
- **Enable's guard.** `enable` refuses (`no_live_deploy`) when the skill's sha has no `live` row, so `/disable` then `/enable` can't activate a denied or pending first deploy. A `rolled_back` row counts when its `restores_git_sha` once had a `live` row.
- **`main` is authoritative.** After reconciliation every enabled skill's `skills.git_sha` is on `main`. A pending or denied first deploy's sha is not, and it runs nothing.

### Approve-time merge `[proposed]`

An approve after another skill has deployed is refused today, and the tip must be registered again. With the merge it still deploys the code that was judged, when `main`'s changes stay out of `skills/<name>/`.

- **Guard**, read before the transaction: `git diff --name-only main...<reviewed sha>` names only `skills/<name>/`, and the merge `git merge-tree` computes has a `skills/<name>/` tree equal to the reviewed one's.
- **The commit** is a merge, never a rebase: `main` is the first parent, so `main` still only fast-forwards, and the reviewed commit stays a parent. It carries a `Cogmo-Reviewed` trailer.
- **The row** keeps both: `git_sha` is the merge, and `reviewed_git_sha`, a column that exists and today equals `git_sha`, or is null on a row older than it, is what was judged. Their inequality will be legal only on a `live` row (a CHECK).
- A failed guard is `non_fast_forward_at_approve_time`. A compare-and-swap lost to another deploy runs approve once more from a fresh read. A crash before `update-ref` leaves an unreachable commit; one after it is met by a repeat, which finds the merge is `main` itself.
- **Residual:** the merge brings in the toolchain files `main` changed, which verify didn't run against. A run reads only `skills/<name>/`.

`superseded` and `refused_against_sha` belong to [re-merge](skills-authoring.md#re-merge), and `blocked` to [the unbuilt tiers](skills-authoring.md#risk-tiers-without-a-human).

### Per-state data

Two CHECKs tie the per-state columns to `status`. Each is a single field, so it keeps its own column rather than a JSONB blob.

| `status` | `resolved_at` | `approved_by` |
|-|-|-|
| `pending_approval` | null | null |
| `live` | set | the approver; null when the owner approved from the CLI, or nobody had to |
| `denied`, `rolled_back` | set | null |

A writer that violates one raises `23514` before `update-ref`, so nothing moves: a bug, surfaced as a throw.

### Failure modes

A coding task's auto-register runs once. `register_skill` is `retry: "safe"`, so a chat turn may run it up to three times; it takes no key, and `register` converges as below. Every other repeat is an operator's.

| Failure mode | State left | Why it is safe, or the residual |
|-|-|-|
| Deny or approve of an unknown or resolved row (a second tap) | nothing written | the guarded UPDATE matches no row; the caller gets the row's status |
| Approve racing a deny or another approve | one resolution | the loser's first UPDATE raises `40001`, and its retry reads the winner's status |
| Two registers of one skill at once | may be: a live deploy beside a stranded pending row; two pending rows; a thrown `23505` for two first deploys | **Residual**, until the advisory-lock audit (`todo.md`). A stranded row blocks register until it is denied; approving it is refused unless `main` already holds its tip. Only a lock taken before the snapshot closes the mixed case |
| `register_skill` runs again after its commit | `branch_not_found` after a live deploy, which deletes its branch; with the branch still there `no_op`, or `non_fast_forward` once `main` has moved on; after a pending one the checks and tests run again, then `pending_deploy_exists`, or a refusal if one of them now fails | the database is consistent; only the reply misleads. **Residual:** a crash between the commit and the emit posts no notification; `/skills` names the pending id |
| `main` moves between the checks and `update-ref` | nothing committed | the compare-and-swap throws inside the transaction, and the caller retries |
| `update-ref` lands, then the commit fails or the process dies | `main` at the new sha; the database as before | **the database decides what runs**, so the code doesn't execute. A repeat of the register, approve or rollback converges. **Residual** until then: every other branch is `non_fast_forward`, and if the operator denies instead, `main` keeps a denied commit. See the repair below |
| Deleting the branch after a register fails | the deploy is live, the branch lingers | logged; delete it by hand |
| The mirror push fails | the deploy is live, the remote lags | the mirror's reconcile pushes within a tick ([Repo location](skills.md#repo-location)) |
| A rollback while a deploy of the skill is pending | the pending row stays | the owner's override. A later approve is refused until the tip merges `main`. **Residual:** a rollback to the pending sha itself puts unreviewed code live |
| A Roll back tap racing another deploy, or a second tap | the winner's version live | the loser's `skills` UPDATE raises `40001`, and its retry refuses `live_version_moved` |
| A rollback's commit fails after `update-ref` | `main` at the restoring commit, the old version still running | the operator repeats it. The repeat finds the restoring commit by its trailer and records it instead of making a second |
| A rollback to a sha that never had a `live` row, then a disable, then an enable | `no_live_deploy` | accepted, and stated at the guard |
| A disable lands while a deploy is pending, and then it is approved | the skill is enabled again | **Residual** until [Skill activation](#skill-activation-proposed) |

**Repairing a `main` that holds a denied commit.** Before any further deploy, rewind `main` to the newer of the recorded layout commit and the `git_sha` of the newest `resolved_at` among `live` and `rolled_back` rows **across all skills**: this skill's own sha would drop other skills' later deploys. Then push with a lease on the dropped sha: `git -C $COGMO_SKILLS_PATH push --force-with-lease=main:<dropped sha> origin main`.

## Skill activation `[proposed]`

Register and approve set `disabled = false` whatever turned the skill off. So a skill the owner disabled comes back when a pending deploy is approved. S12 (`todo.md`) replaces the flag with a state on the `skills` row.

| `activation` | Meaning |
|-|-|
| `awaiting_first_deploy` | inserted by a first deploy that has not gone live |
| `live` | enabled |
| `disabled_operator` | `/disable` |
| `deregistered` | `deregister` |
| `disabled_error_rate` | the [auto-disable breaker](skills-authoring.md#auto-disable) |

```
insert ─▶ awaiting_first_deploy ──approve, a live register, an Override──▶ live
insert (a live tier) ──────────────────────────────────────────────────▶ live
live ──disable──▶ disabled_operator    live ──breaker──▶ disabled_error_rate
live, disabled_operator, disabled_error_rate ──deregister──▶ deregistered
any disabled state ──enable, rollback, a Repair's deploy──▶ live
```

`disabled` stays as a projection under a CHECK (`disabled = (activation <> 'live')`), for the due pick and the listings.

| Transition | Guard | Writes |
|-|-|-|
| insert → `awaiting_first_deploy` or `live` | no row for the name | the row; run-as when it goes live with a schedule |
| `awaiting_first_deploy` → `live` | `activation = 'awaiting_first_deploy'` | the sha and manifest; run-as afresh |
| `live` → `disabled_operator` | `activation = 'live'` | run-as cleared |
| `live` and disabled states → `deregistered` | the state read | run-as cleared; an open shadow fire `superseded` |
| `live` → `disabled_error_rate` | `activation = 'live' AND git_sha = $sha`, the sha whose runs tripped the rule | run-as cleared; the notification after the commit |
| any disabled state → `live` by enable, rollback or a Repair's deploy | the state read; for enable, its guard above | run-as afresh |

**Decision:** any other register or approve of a disabled skill writes the sha and keeps the activation, and `RegisterResult` carries `enabled: false`, so every message says the skill stays off.

| Failure mode | Why it is safe, or the residual |
|-|-|
| A disable and a deploy at once | both update the `skills` row, so the second raises `40001` and retries from the first's result |
| The breaker fires after a new deploy | its guard names the old sha, so it matches no row |
| `skills/run.failed` is lost | **Residual:** the rule reads the runs again at the next failure |
| A guarded UPDATE matches no row | the caller gets the state the row holds, as a value |
| A Repair's deploy lands after the owner disabled the skill again | accepted: the Repair was the owner's request, and its message says it is live |
| The migration | `live` where enabled; `awaiting_first_deploy` where the sha never went live; else `disabled_operator` |

## Register-time gates `[confirmed]`

What Cogmo can decide on the host from the tip's files, before any sandbox session. They are a pure function of the files and the build's rules, and write nothing.

| Gate (id) | Rejects | Scope |
|-|-|-|
| Size (`size`) | over 1000 lines or 120,000 characters | `skill.py`, `test_skill.py` |
| Syntax (`syntax`) | what the vendored tree-sitter grammar can't parse | `skill.py` |
| Entrypoint (`entrypoint`) | anything but one undecorated top-level `async def run` | `skill.py` |
| Dynamic code (`dynamic_code`) | code or imports built at run time | `skill.py` |
| Effects (`effects`) | a literal URL off `network.allow`, a literal secret name not in `secrets:` | `skill.py` |
| `wasm-lint` (`wasm_lint`) | imports of the wasm bridges and of modules that open sockets ([Wasm-tier boundary](skills-runtime.md#wasm-tier-boundary-confirmed)) | `skill.py`, wasm tier |

They run in four stages, each reporting everything it found: Size, on the text; Syntax; the other gates; the classifier, on the same tree.

**Terms.** A `ctx` call is `<x>.<namespace>.<method>(…)` where `<x>`'s nearest binding is a function parameter (not a method's first). `client.files.list()` and `self.http.get()` don't match. **Residual:** a context reached another way (`c = ctx`, `self.ctx`) isn't read, and a helper's parameter that happens to have a `.files` or `.http` is. A string literal has no interpolation; for a URL or a secret name, one with an escape counts as non-literal.

**Size.** Bounds the parse, and keeps skills small enough to review. Characters are UTF-16 code units. A blob over 360,000 bytes is refused unread.

**Syntax.** The classifier walks this tree, so code it can't read isn't deployed even where CPython accepts it. **Residual:** syntax newer than the vendored grammar (PEP 696 type-parameter defaults) is refused until the grammar is refreshed.

**Entrypoint.** `run` has one module-level binding of any kind: an `async def`, undecorated, with exactly two parameters, neither starred nor keyword-only. Where the module defines `Input` or `Output`, the first parameter or the return is annotated with that bare name. It is stricter than the wasm tier on purpose: what a decorator returns can't be decided from source.

**Dynamic code.** Refused: `exec`, `eval`, `compile` and `__import__`, by name or through `builtins`; `importlib.import_module`; and `getattr` on an imported module with a name that isn't a literal. So every import is static, which the classifier and the wasm tier's package scan rely on. There is no scope analysis, so a skill's own function named `compile` counts. **Residual:** other indirection (`vars(m)[name]`, `runpy`) passes; it catches drift and is no boundary.

**Effects.** The gate refuses a call as the `ctx` handler would. An f-string URL counts as literal when the text before its first field already fixes the host, as WHATWG parses it. A non-literal URL or name is left to the run. **Residual:** a literal URL on a port other than 80 and 443 passes for a host listed without a port, and the egress proxy refuses it at run time ([Declared egress](skills-egress.md#declared-egress-confirmed)).

**Outcomes.** A finding is terminal for the tip: `<id>: skills/<name>/skill.py:<line>:<column>: <message>`, 1-based, in UTF-16 code units. A gate that throws is the pausing `registrar_unavailable: parser`, logged with the error's class and frames and not its text. `bootstrapSkillRunner` loads the grammar, so a broken image stops the process at startup.

**A live skill is never judged again** by a gate, check or test added later. Its next edit must pass, and a deploy left pending by an older build goes live on the owner's tap. **Residual:** a release that tightens a gate can refuse the repeat of a register whose `update-ref` landed and whose commit failed.

An external write with no `Idempotency-Key` gets no finding: a note would have no reader before the review stage ([skills-authoring.md](skills-authoring.md#verify-stage)).

## Register-time CPython checks `[confirmed]`

Checks that need CPython run in one short-lived session of the skills image, for either tier. The session runs no code of the skill or its dependencies.

| Check (id) | Runs | Rejects |
|-|-|-|
| `syntax` | `ast.parse` and `compile` in the image's CPython | a file CPython refuses. It rejects alone, since the other tools can't read the file |
| `ruff` | `ruff check` with the toolchain's configuration: `E`, `F`, `B`, `BLE`, `S`, `ASYNC`, `PGH004`, `RUF100`, `RUF102` | any diagnostic. `S101` (assert) is allowed in `test_skill.py` |
| `format` | `ruff format --check` | a file the formatter would change: the layout people read is the formatter's |
| `pyrefly` | `pyrefly check` against the skill's venv and the typed `cogmo_ctx` | any error |
| `imports` | `.cogmo/imports.py` | an import nothing declared installs |
| `suppression` | `.cogmo/suppressions.py` | a pragma wider than its line, one naming no rule, a formatter pragma, or more than 100 in a file |

**The tools** come from the toolchain's own `uv.lock`, built into the image at `/opt/cogmo-skills/tools`, outside any task's path. They add about 83 MB to the image. **Decided:** one image, since a second would need its own pulls and pins, and a worker's memory doesn't pay for it. The runner is `cogmo_skills_runtime.check`: a request on stdin, one reply line.

**Imports.** An import is allowed when it is the standard library's, `pydantic`, `pydantic_core` or `cogmo_ctx`, or when a declared dependency installs it, by the `RECORD` files in the lockfile's venv. `test_skill.py` may also import `pytest`, `pytest_asyncio` and `skill`.
- **Decided:** a module only a transitive dependency installs is refused. A skill declares what it imports, so `import google.auth` needs more than `protobuf`.
- **Residual:** `from a.b import c` passes when a declared package's `a.b` doesn't define `c` and a transitive one installs `a/b/c.py`.
- **Rejected:** `deptry`. It maps by top-level name, so it accepts that `google.auth`; it can run the dependencies' code; its blanket ignore can't be turned off; and it exits 1 for a finding and a crash alike.

**Suppressions.** **Decided:** a suppression names its rule and covers one line: `# noqa: <code>`, `# ruff: ignore[<code>]`, `# pyrefly: ignore[<error>]`. File-wide and bare forms are refused, and so are formatter pragmas. One that suppresses nothing is a finding, so none outlives what it covered. pyrefly honours only its own pragmas, so `# type: ignore` does nothing. Each accepted one in `skill.py` is recorded in `classifier_log`; `[proposed]` the approval card shows them.

**Which session.** 1 CPU, 512 MiB, 256 pids and 120 s, whatever the skill's own `resources` say, with no network.

| Register | Sessions |
|-|-|
| no dependencies | check |
| dependencies | compile, install, then check with the venv volume mounted read-only |
| dependencies with no shared venv volume | refused, `registrar_unavailable: sandbox` |
| no sandbox configured (`SANDBOX_RUNTIME` unset) | none: neither the lockfile compile nor the checks run |

With no sandbox, register warns and goes on. A wasm-only deployment would otherwise be unable to register anything, and the CLI reads the same setting, so it is never looser than serve. A sandbox that is configured and can't be reached always refuses.

**Decided:** every register with a sandbox pays one session start, 1–2 s. Register is rare, and the host has neither CPython 3.14 nor the tools.

**Outcomes.** A finding is terminal, in the gates' format, naming its file. A reply carries 100 findings and then counts the rest, so a body with thousands still rejects instead of overflowing the host's 1 MiB read. uv refusing the lockfile's content (no wheel, a hash that doesn't match, an invalid wheel) is terminal, `lockfile_invalid`. Any other failure (the index, the session, a tool) is `registrar_unavailable: sandbox`: nothing is wrong with the tip.

**Versions.** `classifier_log.toolchain_version` records the release whose tools judged the deploy, from the image's reply, since `COGMO_SKILLS_IMAGE` can name another release than the server's. A mismatch is logged.

| Failure mode | Why it is safe, or the residual |
|-|-|
| The session dies, times out, or the process crashes | nothing is written before the transaction. The session is deleted, or the reaper takes it past its `expiresAt` |
| A tool fails on one body every time | **Residual:** that tip pauses until it changes or a release fixes the tool |
| A content refusal whose message the match misses | **Residual:** it reads as pausing and is met again. A test pins the messages to the image's uv |
| A wasm-tier dependency PyPI ships only as an sdist | **Residual:** Pyodide bundles it, but CPython has no wheel, so the lockfile compile refuses it |
| A bump of ruff or pyrefly restyles, or drops a rule | a live skill keeps running; its next tip needs a reformat or a suppression removed |
| The body exploits a tool | it holds a session with no network, no credential and read-only venvs, deleted after one use |

### The CLI's sandbox

`cogmo skills` builds its own sandbox client (`bootstrapCliSandbox`), so its register and approve meet every check that serve's do.

- It opens its own `serve_instances` and `cogmo_instances` rows, so serve's orphan pass leaves its sessions alone, and closes the second when it exits.
- It runs no crash reconcile, which would reap serve's containers, no reaper and no Docker socket proxy.
- A container-tier `cogmo skills run` isn't served by it, and fails.
- On exit it waits up to 30 s for its sessions to be deleted.

**Residuals.** A CLI that dies before closing its row leaves at most one container until serve's next boot. And a `cogmo serve` that boots while a CLI register runs reaps its session; the register refuses, and a repeat proceeds.

## Register-time tests `[confirmed]`

When the tip has a `test_skill.py`, register runs it with `pytest` in a session of its own with no network, whatever the skill's tier. The deploy records whether it ran. A tip without one registers: `.cogmo/verify` requires the file of a coding task, and register's leniency serves a hand-written skill.

<a id="which-registers-run-the-suite"></a>**Which registers run the suite.** The first row that applies:

| Register | `tests` recorded |
|-|-|
| no sandbox configured | `not_run: no_sandbox` |
| no `test_skill.py` | `not_run: no_test_file` |
| the tip is `main` | `not_run: tip_is_main` |
| a skills image older than the runner | `not_run: image_lacks_runner` |
| otherwise | `passed`, with the count, unless refused |

<a id="the-record"></a>**The record** is `classifier_log.tests`. A refused register writes no row, so it never holds a failure. A rollback records `not_run: rollback`. Null is a row from before the field. `no_shared_venv`, `no_offline_session` and `wasm_tier_held` are never written; they stay so stored rows parse.

**The session.**

- It mounts no Docker socket, and the venv volume read-only. The code in it is the skill's, its dependencies' and their pytest plugins'. It runs as the task uid on a read-only root.
- Where the egress proxy is on, a request to a declared host gets a [shadow answer](skills-egress.md#credential-classes) and is never forwarded. `.cogmo/verify` has no proxy, so a suite that calls a declared host can behave differently there.
- **Limits:** memory and CPU are the larger of the check session's and the skill's own.
- **Budget:** 60 s for the suite, 30 s more for the runner. **Decided:** one cap and no per-test timeout, which would be another dependency. At the cap the runner kills pytest's process group and names the test that was running.
- The runner (`cogmo_skills_runtime.skill_tests`) runs pytest as a child with `oom_score_adj` 1000, so the OOM killer takes the suite and the reply still comes.
- **Decided:** a session apart from the checks', so their reply is read before any code they judge has run.

**A wasm-tier skill's suite runs under CPython too.** **Residual:** a suite can pass there where the skill fails in Pyodide. The schema import, which loads the skill in Pyodide, catches an import that does.

**Outcomes.** The report is pytest's JUnit XML.

| The run ends | Register |
|-|-|
| exit 0, with a report that holds a test and no failure | passes |
| exit 1 or 2, naming failed tests or collection errors | a finding each, terminal |
| exit 5, no test | one finding, terminal |
| the cap; any other status or signal; a report that is missing, unreadable, over 4 MiB or at odds with the status; a reply past the host's 1 MiB read | one finding, terminal, quoting the end of pytest's output |
| exit 4, a usage error; no reply; the session failing | `registrar_unavailable: sandbox`, pausing |

A reply carries 100 findings, each cut at 400 characters and masked.

**The reply is the tests' own claim.** Code under test runs beside the runner and can forge it. A forged pass is one an assertion-free test earns too, and a forged failure holds back only its own tip.

**Determinism.** A suite can be flaky, so one tip can get two verdicts. A tip equal to `main` skips it, which keeps off the suite a register whose commit failed after `update-ref`, and a `register_skill` whose result was lost after a live deploy. After a pending one the branch is normally still ahead of `main`, so a repeat runs the suite again; a disabled skill registered from `main`'s own commit skips it.

| Residual | |
|-|-|
| A dry run passes a tip the auto-register refuses, or the reverse | a flaky suite, or one that host contention slows past 60 s. `.cogmo/verify` runs the suite uncapped |
| A `main` the suite never judged deploys untested | `tip_is_main` on the record shows it |
| A dependency's pytest plugin refuses the configuration, or the code exits with status 4 | that tip pauses on every repeat |
| The image and the server are of different releases | the test file may go unlinted; `toolchain_version` names the image that judged it |

## The skills repo toolchain `[confirmed]`

Cogmo owns five entries at the root of the skills repo, so a coding session has the tools and rules register will use:

| Entry | Content |
|-|-|
| `pyproject.toml` | a virtual project: Python pinned to the image's version, uv to the image's, a `dev` group with ruff, pyrefly, pytest, pytest-asyncio and pydantic pinned exactly, a `prepare` group with PyYAML, and the tools' configuration |
| `uv.lock` | its lock |
| `CLAUDE.md` | the authoring rules, generated from `SkillManifestSchema` and `SKILL_EFFECTS` so they can't drift |
| `.gitignore` | caches and virtualenvs |
| `.cogmo/` | `prepare`, `verify` and what they share (`changed.py`, `suppressions.py`, `imports.py`); `skill.schema.json`; the typed `cogmo_ctx/`; `paths`, the list of these entries |

They are checked in under `packages/skills-runtime/toolchain/`, derived files with a drift test each, and `cogmo_ctx/` joins from the image's source. A bump of the image's Python or uv changes the pins, and the drift test fails until `codegen:toolchain` runs. So an author's `requirements.lock` never goes stale through a version skew.

**`.cogmo/verify`** is the repo's `verify_command`, which Cogmo writes at each boot. It runs in a session with no network, after `.cogmo/prepare` has written lockfiles, formatted and fetched ([coding-delegation.md → A repo whose author runs no code](coding-delegation.md#a-repo-whose-author-runs-no-code-confirmed)). It checks each skill whose files differ from `COGMO_VERIFY_BASE`, the commit the task's branch was cut from, and runs every check whatever an earlier one found: the suppression rule, ruff, the format, pyrefly, and `pytest`. The rest of register's checks reach the author through the pre-submit [dry run](#dry-run). Register stays the authority: it judges with the image's configuration, not the branch's.

**Its commit.** At boot, under the bootstrap lock and after the layout move, Cogmo compares each entry on `main` with the release's, and commits the difference on top of `main` under its own identity with a `Cogmo-Toolchain` trailer. The comparison is the recovery check, so it needs no row.

- An operator's own file at an entry is replaced. An author's change to one is `owned_paths`.
- An entry that `main`'s `.cogmo/paths` lists and the release's doesn't is removed. A list naming anything but a plain root entry fails the boot; an adopt refuses such a remote (`remote_toolchain_invalid`) before `main` moves.
- `.cogmo/paths` keeps its place and format in every release.

**Cogmo-only `main`.** The bare layout commit, then only toolchain commits, with nothing under `skills/`. Configuring a remote treats it as unborn, since it holds no skill to keep: an adopt replaces it, then makes the layout and toolchain commits again. The adopt fetches the remote before it takes the bootstrap lock, so a remote that hangs blocks no boot.

| Failure mode | Why it is safe, or the residual |
|-|-|
| A crash before or after `update-ref` | the next boot compares again |
| A deploy lands first | retried from a fresh `main`, up to five times, then the boot fails |
| A branch cut before the commit | `non_fast_forward`; the author merges `main` |
| A checkout with no `.cogmo/prepare` | the install exits 78: `install_failed`, with no fix pass |
| PyPI is unreachable | the install exits 75: the task waits, then ends `install_unavailable`, spending no fix pass ([coding-delegation.md → A fault that is not the author's](coding-delegation.md#a-fault-that-is-not-the-authors)) |
| An older release boots after a newer one | the toolchain follows the running release. **Residual:** in a release older than the toolchain itself, the coding image's uv may fail `required-version`, and every skills task then fails verify until an upgrade |

## Write requests

`[confirmed]`. A request is a write when `isWriteRequest(method, host, path)` says so: any method but `GET`, or a `GET` to an endpoint in `WRITE_ENDPOINTS` (`ast-rules.ts`), the APIs that act on `GET`, such as the Telegram Bot API's `send*`. The classifier reads a call's method, host and path from literals; a method, or a path on such a host, that it can't read counts as a write.

`[proposed]` **The shadow rule** uses the same predicate: a shadow run performs no write, and no request to a host the deploy added ([Shadow first fire](skills-authoring.md#shadow-first-fire)).

## Notifications and undo

Only the installation's owner may use the buttons ([identity.md](transport/identity.md#allowlist-enforcement-confirmed)).

`announceDeployOutcome` serves `register_skill` and the coding-task auto-register. It emits `skills/deploy/outcome` for a live or pending deploy, and nothing for a `no_op`, an `auto` deploy or a rejection.

`skill-deploy-outcome` reads the deploy and posts to every active session of the requester's conversation, in one attempt. **The row's status decides the message**, so a pending deploy approved in between posts as live and a denied one posts nothing. A live deploy posts only while it is the skill's current one, since its Disable button would act on the skill as it now is. The skill's name and facts stay out of Temporal's history.

| Outcome | Message | Buttons |
|-|-|-|
| live, `notify` | the skill, new or `abc1234 → def5678`; its description, reasons, effects, hosts, secrets (raw, or the one destination each goes to), dependencies, schedule and run-as | Disable; Roll back for an edit |
| `pending_approval` | the same | Approve, Deny |
| `rejected` | the findings | — |

- **The message arrives whole**, as a `post_question` ([adapters.md](transport/adapters.md)) with its buttons under its last part. What they say and do is `skills/deploy/deploy-card.ts` and `deploy-question.ts`; their codes start with `skill2`. 4.2.0 and before wrote `skill`, and 3.1.0 and before could cut the message above it, so an Approve of that form on a deploy of more than 3,500 characters approves nothing and asks again whole.
- **The web UI** lists every pending deploy on its Agent page, with the same text and buttons ([web-ui.md](web-ui.md#what-waits-for-an-answer-confirmed)).
- **A rejection** writes no row, so no event can name it. `register_skill`'s reaches the user through the model, and the auto-register posts its own, a [notice](transport/notices.md).
- **Residual:** nothing replays a lost emit or a failed post. `/skills` and `cogmo skills list` name every skill and pending deploy.
- A draft posts its pending deploy's card itself and retries it ([skill-drafts.md](skill-drafts.md)).
- `[proposed]` The owner gets the message when there is no conversation, a daily digest lists `auto` deploys, and a Details button opens the run view (S11, S12).

**Roll back** `[confirmed]` is keyed by the deploy and restores the version it replaced. It acts only while the deploy's version runs, checked before the rollback and again inside its transaction, so a stale message can't undo newer code. A second tap reports it already rolled back; otherwise the answer names `cogmo skills rollback`.

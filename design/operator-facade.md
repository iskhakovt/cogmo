# Operator Facade `[proposed]`

The plan to split `Transport` into the channel contract adapters need and the operator-command surface every edge needs, and to hoist the logic that has accumulated in the facade into use cases. Slice 0 and the parts of slice 1 its table names are built; nothing else below is. Sections become `[confirmed]` as their slices land.

## Problem

`Transport` (`src/transport/transport.ts`) is one interface over seventeen namespaces, built per channel by `startChannels`, and once more each for the web UI and the Direct HTTP API (`src/boot/transport.ts`):

| Fact | Consequence |
|-|-|
| Telegram command and callback routes call every namespace but `directReplies`; the web RPC router reads ten of them; the CLI calls none; `agent/` and `skills/` call none. | The facade is the operator-command surface, not transport. The CLI shares `SkillRunner` with the facade for skills, reaches stores directly elsewhere, has operations the facade lacks (sub-agents, listing and settling scheduled fires) and has provider, model-routing and image-provider commands the facade lacks. The first two share use cases with the setup wizard; image providers are written twice, and rules such as "extra-body is OpenAI-compatible only" are enforced in `cli/model.ts` and nowhere else. The provider, image-provider and model-routing commands are out of this plan's scope; it gives the CLI the identity and facade it needs to adopt them later. |
| `profile-classes`, `skillDrafts`, the sessions, `boundary.resolve`, `coding.cancelTask` and `/repair`'s resume delegate to use cases; the rest runs inline against stores, `SkillRunner`, `McpRegistry` or the publisher. `repos.cloneAndAdd` spawns git; the cooldown-clear policy is written three times (`profiles.update`, `conversations.setProfile`, `conversations.repair`); `conversations.summary` computes a token budget from `llm/models`; `pipelines.resolveGate` does the ownership and gate checks and the emit inline. | One concept, many shapes; most is neither reusable by the CLI nor testable without the facade. |
| `TransportDeps` holds each feature as an optional dependency; six namespaces emit four `*_disabled` codes, and `evolution`, `compaction` and `github_identity` have their own `*_unavailable` codes. | Feature availability is nullable deps, re-derived per call. |
| About 45 methods resolve `(channelId, platformUserHandle) → userId` themselves, then check ownership, call, and map errors; `repos.*`, `models.list` and `mcp.toolBudget` resolve nothing, and `boundary.*` checks no caller: `boundary.start` stores the sender's handle, and `boundary.resolve` resolves that handle, not the tapper's. | The invariant that matters (identity first; cross-user reads collapse to `*_not_found`) is copy-pasted and cannot be audited in one place. It doesn't hold everywhere: coding reads the task before resolving the caller, `conversations.getMessages` answers `access_denied` for another user's conversation, and the methods that resolve no caller don't say so. |
| AGENTS.md describes `transport/` as "how messages arrive and responses are delivered"; `design/transport/adapters.md` says adapters never see user ids, which isn't so. | A reader of the rules cannot find where operator commands belong. |

## Target shape

```
src/transport/                      channel contract: adapters, sessions, identity, boundary, chat defaults, delivery, store
  transport.ts                      interface Transport   (one per channel)
src/operator/                       application facade: operator commands over the domain
  operator.ts                       interface Operator    (one per process)
  principal.ts                      class Principal + the two minters
  errors.ts                         OperatorError
  namespaces/*.ts                   validate ids → use case → error map, nothing else
```

### `Principal` `[proposed]`

```typescript
/** A resolved caller. Minted only in this file; adapters receive it opaque. */
export class Principal {
  readonly #userId: string;
  readonly via:
    | { kind: "channel"; channelId: string; identityId: string; handle: string }
    | { kind: "owner" };          // the bootstrap owner acting from the CLI or an automated trigger
  // constructor is module-private
}
/** Transport-side minter: resolves the handle on this channel; `expectUserId` makes a mismatch `identity_rejected`. */
export function resolvePrincipal(…, opts?: { expectUserId?: string }): Promise<Result<Principal, { code: "identity_rejected" }>>;
/** Owner minter: takes the owner the bootstrap already resolved. */
export function ownerPrincipal(userId: string): Principal;
/** Accessor for `src/operator/` and transport's own session code. */
export function userIdOf(p: Principal): string;
```

- The class has a `#private` field, so no object literal type-checks as a `Principal` and only `principal.ts` can construct one.
- All three exports are fenced by a Biome `noRestrictedImports` override: `src/transport/adapters/**` and `src/web/**` may import neither the minters nor `userIdOf`; `src/cli/**` likewise. `ownerPrincipal` is called only from the CLI dependency loaders in `main.ts` and from `boot/`; `resolvePrincipal` only from `transport/` session code; `userIdOf` from `src/operator/` and transport's session code (`createConversation`, `resumeConversation`, `current`, `chats`). An adapter holds the value and cannot read or mint one. (Biome matches the import specifier, so the override uses `patterns` with a `**/operator/principal.js` group, and restates the existing `p-retry` path. Slice 2's fixture test covers both.)
- `via.owner` maps onto the existing `SkillDeployOrigin { kind: "owner" }` (`skills/deploy/origin.ts:21`); `via.channel` carries the `identityId` that `SkillActor` and `skill_deploys.approved_by` need.
- A channel-minted principal is valid only on its channel: `Transport` methods on channel B reject a principal whose `via.channelId` is A with `identity_rejected`. An owner principal is valid on the operator only; no `Transport` method accepts one, since no caller needs that.
- `ownerPrincipal` is not on `Operator` and not reachable from `AdapterDeps`. `TransportDeps.defaultUserId`, which `createTransport` never reads today, is the owner id the loaders pass.
- `principal.ts` lives in `src/operator/` and transport imports its class and minter as values; `src/operator/` imports from `src/transport/` as types only (stores are injected), so the two modules do not form a value cycle.
- What this does and does not close: adapters cannot read a principal's id. They still receive a `CodingStore` through `AdapterDeps` (`codingProgress`) and profile DTOs that carry `userId`; removing those is follow-up work outside this plan, and the `identity.md` rewrite says so.

### `Transport` (per channel) `[proposed]`

```typescript
interface Transport {
  senders: { admits(handle: string): Promise<boolean> };
  identify(handle: string, opts?: { expectUserId?: string }): Promise<Result<Principal, { code: "identity_rejected" }>>;
  resolveSession(address: string): Promise<Session | null>;
  createConversation(address: string, principal: Principal, opts: …): Promise<Result<OpenedSession, TransportError>>;
  resumeConversation(address: string, principal: Principal, target: …): Promise<Result<Session, TransportError>>;
  closeSession(sessionId: string): Promise<CloseSessionOutcome>;
  emit(sessionId: string, content: InboundContent, platformTs: Date): Promise<Result<{ inboundMessageId: string }, TransportError>>;
  uploadAttachment(data: Buffer, mediaType: string): Promise<string>;
  current(principal: Principal, address: string): Promise<Result<CurrentConversation | null, TransportError>>;   // today conversations.getCurrent
  chats: ChatsNamespace;          // per-address default profile
  boundary: BoundaryNamespace;    // per-chat hold
  // Also here: the web chat's conversations.create (by address, opens no session), closeActiveSession,
  // acceptKeyed, and the Direct channel's own: directStatus, closeDirectSession, directReplies (written by address, polled by token hash).
}
type TransportError =
  | { code: "session_not_found"; sessionId }
  | { code: "identity_rejected" }
  | { code: "conversation_not_found" }     // shared with OperatorError
  | { code: "profile_not_found" }          // shared: chats.*, current
  | { code: "session_closed"; sessionId }
  | { code: "access_denied"; reason };     // shared
```

Everything address-keyed stays here. The operator-side methods that take an address today (`conversations.summary`, `conversations.compact`, `evolution.triggerReflection`, `skills.approveDeploy`, `skills.enable`, `skills.rollbackDeploy`) become id-keyed on the operator: the adapter calls `transport.current(principal, address)` first and passes the conversation id (or `null`, for `approveDeploy`'s "tapped outside a conversation" case that `SkillDeployOrigin.user.conversation` already models). `current` returns a `Result` so a wrong-channel principal is `identity_rejected`, not `null`.

### `Operator` (one per process) `[proposed]`

```typescript
interface Operator {
  conversations: { list, getMessages, summary, setAlias, setProfile, repair, compact, setVoiceMode };
  profiles; profileClasses; compartments; models; repos; coding; pipelines; skills; scheduling; mcp; evolution;
  skillDrafts;                     // added since the plan
}
```

Every method takes a `Principal` first. System-level reads (`models.list`, `repos.list`, `mcp.toolBudget`) take it and ignore it, documented as such on the method, so a later per-user policy needs no API change.

### `OperatorError` `[proposed]`

```typescript
type OperatorError =
  | { code: "conversation_not_found" } | { code: "profile_not_found" } | { code: "access_denied"; reason }   // shared with TransportError
  | { code: "alias_taken" } | { code: "operation_not_permitted" }                                           // operator-only today (setAlias, coding)
  | { code: "invalid_id"; field: string }                                   // any id argument that is not a UUID, before the first query
  | { code: "feature_disabled"; feature: OperatorFeature }                   // replaces repos/sandbox/skills/pipelines/mcp `*_disabled`
  | … every other current TransportError code except session_not_found, session_closed and identity_rejected …
```

- The shared set is derived from the emitters, not chosen: `profile_not_found` is raised by `chats.*` and `getCurrent` on the transport side and by `profiles.*` on the operator side; `alias_taken` and `operation_not_permitted` are raised only by operator-side code.
- `identity_rejected` leaves the operator side: a `Principal` is the proof. The coding and pipelines ownership checks that return it today return `task_not_found` / `pipeline_run_not_found` instead, the same collapse the other namespaces use; this is a `data.code` change and lands in slice 2 with the Telegram renderers (`keyboard-callbacks.ts`, `profile-dialog.ts`) that print it. A tap refused for its identity leaves the gate's buttons in place today, and `pipeline_run_not_found` clears them, so the renderer has to keep telling the two apart or a stranger's tap removes the owner's buttons.
- `schedule_id_malformed` is replaced by `invalid_id`. `evolution_unavailable`, `compaction_unavailable` become `feature_disabled`; `github_identity_unavailable` stays (it is a runtime condition, not a feature switch).
- One union, mirrored in `packages/contracts` through the existing parity assert. The Telegram error renderers (`commands/reply.ts`, `repo-dialog.ts`) change in the same PR as the codes.

### Feature availability `[proposed]`

```typescript
interface OperatorFeatures {
  coding?: { codingStore; secretsStore; reposDir };      // also serves `repos`
  skills?: { skillRunner; skillStore; skillDraftStore };
  pipelines?: { pipelineRunStore };
  mcp?: { mcpRegistry };
  evolution?: { triggerReflection };
  compaction?: { compactConversation };
}
```

`createOperator(core, features)` reads the bag once. For `coding`, `skills`, `pipelines` and `mcp` an absent feature yields a namespace stub: every `Result`-returning method returns `feature_disabled`; `mcp.toolBudget` becomes `Result`-returning in slice 2, and `summary.mcp` keeps its explicit `null` for "not wired". `evolution` and `compaction` gate one method each (`triggerReflection`, `compact`): the evolution read methods stay available without a reflection trigger, as today, and `compact` lives on a namespace whose other methods need no feature. Core deps (`runInTx`, `agentStore`, `transportStore`, the `EventPublisher`, the owed-event store and its relay) are required. `Transport` keeps `sessionReceive`, `idleTimeoutMs`, `defaultProfileId`, `attachments` as its own config; nothing optional remains on it.

### Namespace rule `[proposed]`

A namespace method validates its id arguments (`invalid_id`), calls one use case in `src/agent/<domain>/<verb>.ts` (or `src/skills/`, `src/mcp/`) with `userIdOf(principal)`, and maps the use case's error union onto `OperatorError` with `match().exhaustive()`. Ownership checks live in the use case, so the CLI gets them too.

## Design decisions

| Decision | Choice | Why | Rejected |
|-|-|-|-|
| Split axis | By consumer (channel contract vs operator commands) | Namespaces are already by domain; what differs is who calls them and with what identity. An adapter should see a small contract. | N domain facades: an object per namespace to inject, no smaller adapter contract. |
| Identity handoff | A branded `Principal` class minted only by transport and the CLI runner | Keeps identity resolution inside transport, lets the operator be process-wide, gives the CLI an explicit identity, and cannot be forged by an adapter. | `userId: string` (any string passes). A structural `Principal` interface (any literal passes). Operator per channel (keeps N instances and the handle leak). |
| Where ownership checks live | In the use case, keyed on the user id | Reaches the CLI and any future edge; the facade cannot forget. | In the facade: every edge that bypasses it bypasses the check. |
| Address-keyed methods | All on `Transport`; operator methods are id-keyed, adapters resolve the address first via `transport.current` | One rule, no exceptions, and the operator never needs a channel. | Operator resolves the session from `via.channelId`: re-introduces channel knowledge into the operator. |
| Error unions | Two explicit unions with three shared codes; one `OperatorError` mirrored in contracts | The web client reads one schema; one mirror is enough. | Per-namespace unions: a mirror and an `unwrap` variant for each. |
| `runGit` | Stays in `secrets/git-askpass.ts` for this plan | It is called from files across coding, skills and transport; `src/util/` is stateless helpers only (AGENTS.md), so it cannot go there, and a new `src/git/` module is an architecture change to decide on its own. | Moving to `util/` (violates the module rule). |
| Module name | `src/operator/` | Matches "operator" as the repo already uses it for `cogmo` commands. | `src/app/` (says nothing); `src/admin/` (`data-model.md` deliberately has "no admin role in code"). |

## Design gaps found while planning

1. **The CLI has no identity model.** It reaches stores directly and calls `getFirstUser` where it needs a user (`cli/subagent.ts`, `cli/mcp.ts`, `cli/profile.ts`, `main.ts`). `SkillDeployOrigin.owner` already names the concept; `ownerPrincipal` makes it the one way the CLI acts, minted in the command dependency loaders in `main.ts` (`loadSkillsDeps` and siblings; `cli/run.ts` only declares the loader type). `getFirstUser` stays for `boot/` and `seed.ts`, which resolve the owner at startup.
2. **System-level operations have no stated policy** (`models.list`, `repos.*`, `mcp.toolBudget`, `boundary.resolve` take no caller identity). Uniform principal argument; "system-level, principal ignored" written on each.
3. **Feature-disabled is derived per call from nullable deps**, under three different code families (`*_disabled`, `*_unavailable`, optional callbacks). One `features` bag, one code.
4. **A non-UUID id is a crash, not an error**, on the web path: `rpc-contract.ts` accepts `z.string()` for ids and only `scheduling` guards. (Telegram callback regexes pin a UUID, except the boundary's, which takes any 36 hex digits and hyphens, and resume's, which takes an alias or an id.) One `invalid_id` guard at the operator boundary.
5. **Most facade logic is tested only against a mocked store** (the sessions and Direct replies aren't). Hoisted use cases get PGlite tests for ownership and the cross-user `*_not_found` collapse. The `40001` convergence the keyed inbound inserts rely on needs the real driver and stays in the integration tier (`keyed-insert.integration.test.ts` is the shape); it is out of scope here.
6. **`AdapterModule` is a plugin boundary and it changes.** `AdapterDeps` gains `operator`. The Adapter Interface and Trust Boundary sections of `adapters.md`, the AGENTS.md row and the namespace rule land in the split PR itself, not after.
7. **The cooldown clear is written three times** (`profiles.update`, `conversations.setProfile`, `conversations.repair`). One use case, `agent/conversation/clear-cooldown.ts`, which clears the column and emits nothing.
8. **`conversations.summary` is a read model** computed in the facade from `llm/models` limits. It belongs in `agent/conversation/summarize-conversation-state.ts`.
9. **`repos.cloneAndAdd` runs git from a facade method.** The clone moves to a use case. Its URL check (`remoteUrlRefusal`, `agent/coding/open-pr.ts`: no leading `-`, helper syntax or credentials) and the `--` before the URL move with it.
10. **The web gate already resolves a user id** from `web_sessions` and then passes the owner *handle* to every call. After the split the gate mints the `Principal` through the web channel's `transport.identify(ownerHandle, { expectUserId: session.userId })`, so the comparison happens inside transport (the gate is fenced from `userIdOf`); a mismatch is `identity_rejected`, which the gate turns into a 401 and a warn log. The chat path uses the same principal.
11. **`adapters.md` states a rule that is already untrue** (`adapters never see user ids`): adapters receive a `CodingStore` (through `codingProgress`) and profile DTOs with `userId`. The rewrite narrows it to what the branded `Principal` guarantees and names the remaining exposure as follow-up.
12. **Test factories.** `mockTransport*` is used across the adapter and namespace tests. The factory gets an `Operator` twin; the churn lands with the signature change (slice 2), not the split.
13. **Identity resolution honours a wildcard row on a `fixed` channel only** (`resolveIdentity`); an exact handle matches in every mode. `chk_wildcard_handle` ties the wildcard to a null handle, not to the mode, so a stray wildcard row can exist on another channel. `transport.identify` queries only the channel mode's row type, with a red-first test for the stray-wildcard case.
14. **The event port.** What slice 1's pipelines row emits goes through `EventPublisher` (`src/temporal/event-publisher.ts`). Coding's plan approval and `conversations.repair`'s resume record an owed event in the transition's transaction instead ([owed-events.md](owed-events.md)).

## Migration plan

Slice 0, the inbound content model's move to `src/agent/conversation/inbound-content.ts`, is built.

Logic moves before interfaces change, so the split is mechanical. `main` is consistent after every PR.

### Slice 1 — hoist facade logic into use cases (one PR per namespace) `[proposed]`

No interface change. Each PR hoists one namespace's methods into `(deps, args)` use cases with PGlite tests, leaving the namespace as validate → call → map. Behaviour changes only where a row says so.

| Namespace | Use cases | Notes |
|-|-|-|
| `repos` | `agent/coding/{clone-repo,add-repo,remove-repo}.ts` | The URL check and `--` move with the clone (gap 9). `runGit` stays where it is. |
| `profiles` | `agent/profile/{create,update,delete,set-class}-profile.ts`; `agent/conversation/clear-cooldown.ts` | Gap 7; the clear use case is shared with `conversations`. `delete`'s count-then-delete lives in the store and is a separate fix, not this plan. |
| `conversations` | `agent/conversation/{summarize-conversation-state,set-alias,set-profile,repair-conversation,set-voice-mode,compact-conversation-for-user}.ts` | Gap 8; `setProfile`/`repair` reuse `clear-cooldown`. `compactionFailureReason` moves as is. |
| `coding` | `agent/coding/approve-plan.ts`; the cancel is built (`cancel-coding-task.ts`) | Ownership + conditional transition; the approval's event stays owed in the transition's transaction. Keeps returning `identity_rejected` until slice 2 swaps it. |
| `pipelines` | `agent/pipeline/resolve-gate-for-user.ts` | Gate-token check + emit through `EventPublisher`. Returns `identity_rejected` until slice 2, as `coding` does. |
| `scheduling` | `agent/scheduling/{list,remove,…}-scheduled-task.ts` | Ownership and the id guard move; the guard becomes the shared `invalid_id` in slice 2. |
| `evolution`, `compartments` | `agent/evolution/*`, `agent/core-memory/*` | `trigger-reflection.ts` and `find-unknown-compartment.ts` are built; the reads are store-direct. |
| `skills`, `mcp` | `approveDeploy`, `denyDeploy` and `enableSkill` (`skills/deploy/{approve,deny,activation}.ts`) already exist behind the runner; `mcp/parse-server-config.ts` | Only the MCP config parse is logic; the registry already returns `Result`s, so the `mcp` namespace mostly loses its disabled checks. |
| `chats`, `boundary`, `senders`, `sessions` | stay transport-side; `chats.*` moves to `transport/chat-defaults/*.ts` use cases; the sessions' are built (`transport/sessions/*.ts`) | Out of the namespace, not out of the module. |

### Slice 2 — `Principal`, `identify`, `invalid_id`, `features` (one PR) `[proposed]`

Still one facade. `principal.ts` with the class and `resolvePrincipal` (`ownerPrincipal` arrives with its caller in slice 3, so knip stays clean); `Transport.identify`; every namespace method's first argument becomes `Principal`; `invalid_id` at every id argument; `OperatorFeatures` replaces the optional deps and the `*_disabled`/`*_unavailable` codes become `feature_disabled`; the coding and pipelines `identity_rejected` returns become `*_not_found` (contract and Telegram renderers in the same PR); `identify` queries by channel mode (gap 13, red-first). The Telegram routes and the web gate call `identify` once per update/request (gap 10). This PR carries the factory churn (gap 12) and the Biome restricted-import override. Because the adapter contract changes here, `identity.md`'s resolution order and the Transport section of `adapters.md`, its "never sees user ids" rule included, are rewritten in this PR, not in slice 3.

### Slice 3 — the split (one PR) `[proposed]`

- `src/operator/` with `Operator`, `OperatorError`, `createOperator`; namespace files `git mv`'d from `transport/namespaces/`; `Transport` shrinks to the channel contract; the address-keyed operator methods become id-keyed and their adapter callers resolve via `transport.current`.
- `AdapterDeps` gains `operator`; `startChannels` builds one `Operator` and hands it to every adapter; `boot/web.ts` and the RPC context carry both. `ownerPrincipal` is added and the CLI dependency loaders in `main.ts` build an `Operator` the same way `boot/` does (`createOperator` with the features the env enables), so the CLI commands that share an operation with the facade (`skills` first) call `operator.*` with the owner principal.
- `packages/contracts`: `TransportErrorSchema` → `OperatorErrorSchema`, `TRANSPORT_ERROR` → `OPERATOR_ERROR`, parity assert kept.
- Docs in the same PR: AGENTS.md `src/operator/` row and the shrunk `src/transport/` row; the namespace rule in `store-pattern.md`; `adapters.md` Adapter Interface and Trust Boundary sections rewritten to point at the two interface files; `web-ui.md` Admin path; `overview.md` glossary (`Operator`, `Principal`); this doc's sections → `[confirmed]`. `todo.md` carries one entry per remaining slice under "Operator facade"; each is deleted as its slice lands.

## Test strategy

- Slice 1: each hoisted method's existing namespace test runs against the use case before the namespace is thinned, so a move that changes behaviour fails. PGlite tests for ownership and the cross-user `*_not_found` collapse on every use case that has one.
- Slice 2: `invalid_id` matrix (one bad id per id argument); `identify` mode matrix (fixed / mapped / create × wildcard row present / absent), red first on the stray-wildcard case; `feature_disabled` per stub; a compile-time test that a `Principal` literal does not type-check; the Biome override has a positive and a negative fixture like `biome-plugin.test.ts`, including a relative `../../operator/principal.js` specifier from a fenced directory and a `p-retry` import to show the top-level path still applies.
- Slice 3: typecheck and `contracts-parity.ts` are the gates; one integration test runs a Telegram control command and one web RPC call through the new wiring.

## Risks

- **Scope creep in slice 1.** Each PR hoists one namespace and changes behaviour only where the table says. A store-level fix (`profiles.delete`) is a separate PR.
- **Contract break for the SPA and Telegram renderers.** `feature_disabled`, `invalid_id` and the rename change `data.code` values the Telegram renderers match on and the SPA prints. Each lands with its consumers in the same PR; the parity assert catches a missed mirror.
- **Idempotent emits.** The hoisted pipeline emit and the owed events of the coding approval and `/repair`'s resume are made outside any workflow and must keep their event names and idempotency ids; a unit assertion on the sent event's name and `id` is the gate.
- **A half-moved tree.** Slice 3 is a large mechanical diff and is one PR, opened and merged the same day.

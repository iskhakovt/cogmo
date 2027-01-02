# Boundaries

Which code may import which, which feature owns a rule, and the steps that get there. Steps A to J and L to N are `[confirmed]`. Q is `[proposed]`. K, O and P [are not steps](#not-steps-k-o-and-p-confirmed). `todo.md` lists what isn't built. Paths are relative to `apps/server/src/`.

## The answer `[confirmed]`

Cogmo has the outer half of an onion architecture. Its use cases receive storage, models and channels as interfaces, and each outside library stays in its adapter. The inner half, domain objects with a repository and a mapping per table, is not built: every repository would have one implementation, and it would hide the shared database transaction that crash recovery and "a notice is never sent twice" rest on.

The steps below add three things. Every feature stays.

- **A checked direction.** CI refuses an import that points outwards.
- **Rules with their feature.** Some rules sit in the code that receives a command, so a second caller has to copy them. Each moves to the feature that owns it when a second caller exists.
- **Borders between features.** Most tangles are between two features, where direction doesn't help. Two rules do:
  - Whoever does a piece of work doesn't know who asked for it. It tells the asker when it ends, and is steered only through what it offers.
  - Each fact and each rule has one owner. Others ask the owner; they don't read its tables or keep a copy.

## Rings `[confirmed]`

| Ring | What | Rule |
|-|-|-|
| Features | `agent/`, `skills/`, `mcp/`, `secrets/`, `voice/`, `liveness/`, `serve/`, and the sessions, arrivals and delivery records under `transport/` | A use case owns its transaction and states what it needs as narrow interfaces. Decisions inside it work on values. It imports no entry point and no adapter code, only their types. |
| Adapters and entry points | Stores (`*/store/`), the SDK files in `llm/`, `memory/`, `sandbox/`, `db/`, `temporal/`, `transport/adapters/`, `transport/namespaces/`, `transport/transport.ts`, `transport/registry.ts`, `connector/`, `web/`, `cli/`, `setup/` | They import inwards. An entry point resolves who is calling, calls a use case and maps the error. It holds no rule. |
| Wiring | `boot/`, `main.ts`, `db/schemas.ts`, `temporal/workflows.ts` | Exempt. |

Some couplings are kept on purpose:

| Exception | Why |
|-|-|
| Workflows sit beside their use cases; the use cases don't know the engine | Replay, signals and retries are the behaviour, and a neutral layer would not make the engine cheap to replace ([architecture.md](architecture.md) → Orchestration Coupling). |
| Use cases pass the transaction `tx` on and never call it | One snapshot, one lock order, and one commit for a reply, its deliveries, its owed event and its stage. |
| Drizzle rows are the domain's shapes, and stores join across modules | No mapper per table. Keyed inserts and their retry are Postgres contracts. |
| `llm/`'s message blocks, Zod, ts-pattern, Remeda, neverthrow, logging and metrics are used everywhere | They are shared vocabulary; a second format would be translated at every border. |
| A conversation's name stays in its own table, `aliases` | On the conversation's row, a rename to a name in use would hold that row while it waits for a turn on the conversation that has the name, and so stall a turn. |
| `sandbox/` is one adapter module | Its rules are Docker's API. Limits and approvals stay with the features. |

## The check `[confirmed]`

dependency-cruiser runs in CI beside the other linters, with four rules:

1. No import loops at runtime.
2. `drizzle-orm` only in stores and `db/`, and each vendor library only in its adapter.
3. No feature imports `cli/`, `setup/`, `web/`, `boot/` or `transport/adapters/`.
4. Only stores, of any module, and the migration barrel import a schema file's values.

A generated baseline records the violations that exist, so only new ones fail. It keeps the Drizzle uses outside stores that have a reason, such as checks that run before migration.

The check doesn't cover test files, type-only imports, one feature importing another, `agent/` importing `transport/`, adapters importing features, or whether a caller applies a rule, which only tests show. The workflow bundle and replay tests cover Temporal.

## Steps A to H `[confirmed]`

Nothing changes for the owner except in F. A step stops when its last column comes true.

| Step | What it means | Size | Needs | Stops if |
|-|-|-|-|-|
| **A. Direction check** | [The check](#the-check-confirmed) runs in CI with its baseline. | small | — | the baseline changes without a code change |
| **B. One guard for a private conversation** | Reading a conversation's history, naming it and resuming it share one check that the caller owns it and that it is private, tested as owner, stranger and group through real stores. | small | — | an error code would have to change |
| **C. Cheap direction breaks** | Provider key checks leave `setup/`; the wizard and the CLI get the same one injected and keep their own save rules. MCP answers which servers name a secret, so `secrets/` doesn't read MCP's configuration. The model and voice resolvers ask for the few store methods they call. | 2 × small | A | — |
| **D. Four doubles** | Four things recorded or decided twice become one each ([below](#the-doubles-of-step-d)). | 3 × small, 1 × medium | — | see below |
| **E. Sessions own "the chat used last"** | Scheduled messages and skill results ask sessions where to go, and each channel answers "can somebody read this now?" for itself. The choice, its locks and the dispatch stay in one transaction. A pipeline's start keeps its own rule. | medium | — | schedules still need a second answer |
| **F. One schedule** | Scheduled skills move onto the scheduler that fires prompts ([scheduling.md](scheduling.md#skills-on-this-scheduler-confirmed)). A late skill then fires its latest slot, as a prompt does. | medium | E | — |
| **G. The label travels** | Everything derived from a labelled source carries the source's label, and a missing label stays hidden in memory. Tested after the real writers ([access-labels.md](../.agents/rules/access-labels.md)). No central service. | medium | B | a derivative can't carry a label |
| **H. Learning runs one way** | The Observer holds its own inbox, and a steering rule names the turn that contradicted it. | small | — | — |

### The doubles of step D

None depends on another. Those that change a table land one after the other, each with a migration tested on rows from the last release. Moving networks and volumes keeps ids and lineage, with the Docker proxy and the reaper stopped.

| Double | After | Stops if |
|-|-|-|
| A channel's wildcard identity is a null handle and also an `is_wildcard` flag | The null handle alone | any handle resolves differently |
| A coding task's worktree, session, container and plan have unconditional setters beside the writer that checks the run owns the task | The checked writer alone | a real writer has no claim |
| What a model call's outcome means for the turn is decided once for a first return and again for a retry that reads the stored row | One set of rules for both | call order, retry class, degradation or an activity's result changes, since open workflow histories replay over it |
| Task-owned Docker networks and volumes have a table, a status enum and a store path each | One table with a kind. Uniqueness and clean-up rules stay per kind | keys collide, or crash recovery changes |

## Steps I, J and L to N `[confirmed]`

Two change what the owner notices. After I, the agent hears that a coding task failed. After J, questions can be answered in the browser, and one too long for a single message arrives whole.

| Step | What it means | Size | Needs | Stops if |
|-|-|-|-|-|
| **I. Notice** | A text Cogmo itself puts into a chat is one thing. It is claimed before it is sent. An unfinished send is recorded as lost, and an uncertain send is never repeated. Only an agent that may see it is told, and coding failures then reach the agent, as skill results do. The warning about an unreadable schedule stays a prompt, because it asks the agent for a correction. Replies keep their retries and can still repeat after a crash. | medium | — | — |
| **J. Decision** | A question to the owner is shown and answered one way in every channel, first with plan approval decided in coding, then in the browser per feature. Questions derive from existing rows, the exact version is rechecked before the effect, and a repeated tap still records the owed event with the first stamp. No decision is offered where the channel had to cut what is being approved. Trusting a program stays on the command line. | medium, then small each | I | a preview can't be rebuilt exactly |
| **L. The network gate's query** | The query that decides whether a skill run may use the network lives in the store that owns runs, and the gate's store reads no run. Each admission check asks it afresh. | small | — | — |
| **M. Tool sources** | Every source of tools offers them the same way, and the turn stops building other features' services. | medium | — | — |
| **N. A turn doesn't know who asked when it ends** | The turn offers one hook, called inside its commit, and the pipeline implements it. A retry after a lost result reads the committed stage verdict through the same hook and advances nothing. A cut-off or degraded answer fails the run. Failing and preparing a turn get no hook: few lines and imports would go, and the one for failing would sit in the write that must always end. | medium | F, M | — |

## The step after them `[proposed]`

| Step | What it means | Size | Needs | Stops if |
|-|-|-|-|-|
| **Q. The rest** | Each feature re-arms its own open work after a rebuild. Direct clients and connectors share one client registry, and the browser stops hosting Direct and health. A command is defined once, on the plan of [operator-facade.md](operator-facade.md), and so works on more surfaces, except the rebuild, which needs the server stopped. | medium, small, large | — | — |

Registering a provider account once for text, images and speech waits until one credential has to serve several kinds.

## Not steps: K, O and P `[confirmed]`

**K, work tells whoever asked.** A draft already starts, follows and cancels its task through what coding offers everyone, and an approval already wakes the draft that waits for it. The rest would move code without changing what the owner sees. [Drafts that edit a skill](skills-authoring.md#editing-a-live-skill) retires the automatic registration, and `todo.md` has the check before the pull request opens move to skills with it.

**O, waiting and resending.** The turn's store already decides whether an arrival still waits. A resend that read the stored reply would send the same text as the one that rebuilds it, and would fix nothing.

**P, messages have one home.** Each rule about messages already has one owner: the turn decides what waits, sessions choose the chat, and one filter decides who still gets a reply. `transport/` without `adapters/` is the messages' home, and the rest would move files without removing a concept. Q takes the operator commands out of it.

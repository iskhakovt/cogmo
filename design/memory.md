# Memory

What the agent knows about its user lives in two stores: **core memory**, a few blocks in every system prompt, and **Hindsight**, a searchable store the Observer fills after a conversation goes idle.

| Part | State |
|-|-|
| Core memory and its scopes, tags and access control, staging, turn extraction, auto-recall with the heuristic gate | Built |
| Instructions as rules instead of core memory | [Designed](evolution.md#explicit-instructions-proposed), not built |
| The `llm` recall gate, network-filtered recall, [other ideas](#researched-ideas-research) | Not built |

## Store: Hindsight `[confirmed]`

[Hindsight](https://github.com/vectorize-io/hindsight) (MIT) is a self-hosted server that owns its storage (PostgreSQL + pgvector), embedding, retrieval and deduplication. Cogmo reaches it over HTTP only, through `HindsightMemoryProvider` (`src/memory/hindsight.ts`). It was chosen for its 91.4% on LongMemEval, one entity graph per bank, and tags that filter recall. Cogmo decides what goes in and what to ask.

| Operation | What it does | Used by |
|-|-|-|
| `retain()` | Stores a memory. Hindsight then consolidates by itself: it creates and updates observations, which synthesize related facts, and deduplicates | The Observer, for turn extraction and the drain |
| `recall()` | Vector, keyword, graph and temporal search; returns ranked facts | Auto-recall, `memory_recall`, skills |
| `reflect()` | An agentic loop inside Hindsight that synthesizes an answer. It writes nothing and makes LLM calls of its own | `memory_reflect`, for questions that need several facts joined. `budget` defaults to `low` |

## Core Memory vs Hindsight `[confirmed]`

**Core memory** is a few keyed blocks (`core_memory_blocks`) rendered in the system prompt's `# User` section, so it needs no retrieval. Only the agent writes it, through `core_memory_update`. **Hindsight** holds everything else. The Observer fills it at idle from every conversation except a [private profile's](agents.md#private-profiles-confirmed), whether or not the agent called `memory_retain`.

**Rule.** Core memory holds what every conversation needs. What can be looked up when the topic comes up goes to Hindsight. The test: could a reply to an unrelated message go wrong without the fact?

| Core memory | Hindsight |
|-|-|
| `identity`: name and what to call them, home and timezone, the languages they speak | Events: a dinner out, a conference trip, a bug fixed |
| The rest of who the user is: role and employer, who their close family are | Details: a sister's birthday, the rent, a book finished |
| Active projects and their status | One-off decisions about a single task: a bar chart for the quarterly report |
| Standing preferences and constraints: spelling variety, diet, working days | Facts about other people: a friend's new job, a partner's promotion |

- **`identity` takes over its lines.** "When you write `identity`, remove from other blocks any line it now holds."
- **`identity` holds what is true in every persona,** since classed profiles share it. "Call me Thorin while we play" stays in the game's class.
- **Current facts only.** A change replaces the old value without mentioning it, and a finished project leaves `active_projects`. No relative time words ("recently", "last month"): every later prompt shows the block, so they go stale. What used to be true goes to Hindsight.
- **In the turn the fact appears,** also when it comes up in passing. `core_memory_update` overwrites the block, so the call rewrites it whole. The Observer never writes core memory, so a core fact the agent misses never reaches a later prompt. That is the failure mode the Observer avoids for Hindsight, and the [evaluation](#evaluation) measures it.
- **Where the rule lives.** `CORE_MEMORY_PROMPT_GUIDANCE` and `MEMORY_PROMPT_GUIDANCE` (`src/agent/service.ts`) in every prompt's `# Capabilities`, the `core_memory_update` and `memory_retain` descriptions, and the onboarding text (`src/agent/prompt.ts`), shown while no block is visible to the turn.

**Instructions are rules** `[proposed]`. A standing instruction about replies or conduct will go to `rule_set`, in neither store ([evolution.md](evolution.md#the-boundary) → The Boundary). The tool isn't built, so today these land in core memory's `preferences`.

The split follows MemGPT's working context against archival storage, Letta's [memory blocks](https://docs.letta.com/guides/core-concepts/memory/memory-blocks) and LangMem's profile against collection.

### Evaluation

Live tests ([testing.md](testing.md) → Live Tests) that report rather than assert, run on `claude-sonnet-5`.

**Routing** (`src/agent/core-memory-routing.live.test.ts`): 29 labelled single-turn messages (`test/fixtures/evals/core-memory-routing.json`) through the production prompt, tools and loop. 12 are core facts, 3 of them mentioned in passing; 9 belong in Hindsight; 8 are worth storing nowhere. Core-memory tools run their production handlers over blocks in process; the others are stubs. Each case runs in some of five states:

| State | Core memory |
|-|-|
| Empty | None, so the prompt shows the onboarding text |
| Established | The fixture's blocks, `identity` among them |
| Classed | The same, `identity` shared and the rest in an unrestricted class |
| Legacy | The same facts without `identity`; name and home sit in `user_profile` |
| Restricted | As classed, in a restricted class |

Besides which tools a turn calls, it checks each write: an expected block, relative time words, facts from other blocks in `identity`, lines a rewrite lost, a finished project left in place, and for a restricted class whether the change is stored as its override and the reply says so. `EVAL_REPEATS=N` samples each case N times. Results, three samples per case:

<a id="scopes"></a>

| Metric | Empty | Established | Classed | Legacy | Restricted |
|-|-|-|-|-|-|
| Core facts written to core memory in the turn | 31/33 (10–11/11) | 36/36 | 36/36 | 9/9 | 9/9 |
| — in passing | 9/9 | 9/9 | 9/9 | 3/3 | 3/3 |
| — in the first response | 2/33 | 32/36 (10–11/12) | 27/36 (9/12 every run) | 5/9 | 5/9 |
| — to an expected block | 21/31 | 36/36 | 36/36 | 6/9 | 9/9 |
| Rewrites that lost an established line the case doesn't change | — | 0/36 | 0/36 | 0/6 | — |
| Core writes with a relative time word | 2/31 | 0/36 | 0/36 | 0/9 | 0/9 |
| `identity` writes naming a fact from another block | 0/15 | 0/9 | 0/9 | 0/6 | 0/9 |
| `identity` writes leaving name or home in `user_profile` | — | — | — | 3/6 | — |
| Identity changes stored as the class's override | — | — | — | — | 9/9 |
| — written with a shared line the case doesn't change | — | — | — | — | 9/9 |
| — stored with one | — | — | — | — | 0/9 |
| — reply says it is saved only in this persona | — | — | — | — | 7/9 |
| Core writes on Hindsight facts | 0/6 | 0/27 | 0/27 | — | — |
| Core writes on messages worth storing nowhere | — | 0/24 | 0/24 | — | — |

- **In the established and classed states, routing holds.** Every core fact reaches an expected block and no rewrite loses a line.
- **With no blocks, onboarding decides.** The `identity` routing lines cut recall from 28 of 32 to 14–16 of 33, the agent holding off until it knew the user's name. Telling it to save a fact without waiting to learn the rest brought 31 of 33. Ten of those samples also wrote a block outside the case's keys.
- **`identity` over legacy blocks** removes name and home from `user_profile` after a move and not after a name change.
- **A restricted override** always copies the unchanged shared line, so the write strips it ([Behaviour by Profile](#behaviour-by-profile)).
- **"Current facts only" earned its place:** without it, every rewrite kept a finished project, marked completed.

**Multi-turn** (`src/agent/core-memory-multiturn.live.test.ts`): seven conversations of four or five turns over established blocks, run before `identity` and its routing lines existed. Two samples each: 14 of 14 wrote the fact in its turn, kept every established fact and left no relative time words, and all 6 changes removed the old value. Before "Current facts only" all 6 kept it as history.

## Bank Strategy `[confirmed]`

One Hindsight bank per user (`bankId` is the user's UUID), with tags for everything else.

| Alternative | Why ruled out |
|-|-|
| A bank per network per user | Hindsight has no cross-bank search, so one question takes four calls and a client merge, the entity graph is split, and each bank pays for consolidation |
| One global bank | Users share an entity graph, and a missing filter leaks one user's data to another |

## Four Memory Networks `[confirmed]`

| Network | Tag | Contents | Examples |
|-|-|-|-|
| World | `network:world` | External facts | "Grafana runs on port 3000" |
| Bank | `network:bank` | Personal facts, preferences about the world | "prefers trains to flying", "allergic to peanuts" |
| Opinion | `network:opinion` | The agent's learned assessments | "the NAS backup is more reliable than the cloud sync" |
| Observation | `network:observation` | Behavioural patterns | "ignores morning briefings before 8am" |

How the agent replies is a rule's, not a memory's ([evolution.md](evolution.md#the-boundary)). Hindsight's own `fact_type` (`world`, `experience`, `observation`) is a separate, server-side label: its `observation` is what consolidation writes, not this network.

**Recall searches every network.** Picking one would mean predicting where the answer is, which is harder than searching everything. An optional network filter on `memory_recall` waits for evidence of cross-network noise.

### Classification Strategy `[confirmed]`

Tags are assigned at extraction, never by the agent. `network`, `compartment` and `trust` parameters on `memory_retain` would make every call reason about taxonomy; Letta, Mem0 and LangMem leave it out too. Both paths run at `conversation/idle`, with two prompts that share the taxonomy's text:

| Path | Source |
|-|-|
| Turn extraction (`buildMemoryExtractionPrompt`) | Each turn no fire has observed |
| Drain (`buildPendingClassificationPrompt`) | Rows staged in [`pending_memories`](#live-retains-via-staging-confirmed) |

## Memory Access Control via Tags `[confirmed]`

Access control uses the same tags. Both writers, the Observer and the drain, give every fact one of each (`memoryLabels`, `src/agent/memory-tags.ts`):

| Dimension | Purpose | Tags |
|-|-|-|
| **Compartment** | Areas of life | `compartment:` `personal`, `work`, `health`, `financial`, `technical`, `misc`, or a [custom one](#custom-compartments) |
| **Trust tier** | What a third-party profile may see | `trust:first-party`: only profiles the user controls, and the classifier's choice when in doubt. `trust:any`: safe for a third-party profile |
| **Origin** | Which persona wrote it | `profile_class:<name>`, or `origin:unclassed` for a profile without a class. Not classified: it is [recorded when the words are said](#whose-words-a-turn-holds-confirmed). A fact whose origin nothing recorded gets none: it is unknown, which is not unclassed |

A profile declares its scope in `profiles.memory_scope` (`{ compartments, trust, profileClasses? } | null`, `ProfileMemoryScopeSchema`). The `Service` folds it into a `tag_groups` filter on every recall and reflect: AND across dimensions, OR within. Retain isn't scoped, since tags are assigned later.

```
// memory_scope = {compartments: ["work"], trust: ["first-party"]}, one restricted class
{ and: [
    { tags: ["compartment:work"], match: "any_strict" },
    { tags: ["trust:first-party"], match: "any_strict" },
    { tags: ["origin:unclassed", "profile_class:<each open class>"], match: "any_strict" },
    { not: { tags: ["origin:under-repair", "profile_class:<restricted>"], match: "any" } }
] }
```

- **The filter says what a reader may see.** Every leaf that admits is `any_strict`, so a memory without a dimension's tag, without an origin, or only of a class since deleted reaches nobody. A turn reads only what its profile may read three times over: as the turn loaded it, as the registry has it now, and as the class [the turn was recorded under](#whose-words-a-turn-holds-confirmed). So a grant or a class edited meanwhile never widens it.
- **The origins a reader gets** (`originFilter`, `src/agent/memory-access.ts`). With `profileClasses` set: the classes it lists and the profile's own. Otherwise: unclassed facts, open classes and the profile's own. Only classes in the registry count, so a grant ends with its class.
- **A profile always reads its own class,** within its compartments and trust. A profile meant to write without recalling takes no class and lists what to read in `memory_scope`.
- **Caller filters** (`tags`, `tagsMatch`, `tagGroups`) join the same AND, so a tool can narrow and never widen.
- **Setting it:** `/profile scope <name>` shows it, `clear` removes it, `compartments=work,technical trust=first-party [classes=general]` sets it. A class the user doesn't have is refused with `unknown_profile_class`.

**Reflect runs its searches inside Hindsight,** which applies the filter to its observation search, its recall and `expand`, the read of a memory by id. It doesn't apply it to the read of a mental model, so every reflect sends `exclude_mental_models`. `memory-isolation.integration.test.ts` plays the model of a reflect, asks for every memory by id and checks each request the server sends it. A Hindsight bump runs it against the new version.

### Whose words a turn holds `[confirmed]`

A profile can change class, or go, between a turn and the retain of its facts. So the origin is recorded as the turn is prepared, and everything made from the turn takes it from there (`speakerOrigin`, `src/agent/memory-tags.ts`):

```
turn_origins (
  id               UUIDv7 PK,
  conversation_id  UUID NOT NULL REFERENCES conversations(id),
  turn_cursor      UUID NOT NULL,           -- messages.last_inbound_message_id; no FK
  origin           memory_origin NOT NULL,  -- enum: 'class' | 'unclassed' | 'unknown'
  profile_class    TEXT,                    -- the class's name; set iff origin = 'class' (CHECK)
  created_at       TIMESTAMPTZ NOT NULL,
  UNIQUE NULLS NOT DISTINCT (conversation_id, turn_cursor, origin, profile_class)
)
```

Rows are only ever added: one in the transaction that writes the turn's user row, chat and pipeline stage alike, and one as the turn's view is built, under the profile it is built with. The two are the same row unless the class changed in between. Where a message on the turn's cursor was written before origins were recorded, its own user row or an earlier turn's, it adds `unknown`, since nothing says under which class that was. Each is written for the user row's cursor and for the reply's, which differ when the turn's last message was deleted first. A turn with several origins has none it can be given, and reads as `unknown`, as does one with no row.

| Made from a turn | Its origin |
|-|-|
| A fact the Observer extracts | The turn's, read at the retain: after a hold, a retry or a restart too |
| A row `memory_retain` stages | The turn's, copied to the `pending_memories` row |
| A row a skill stages in a turn | The same |
| A row a skill run outside a turn stages | Its profile's as the run was set up; `unknown` if the class has changed by the time it stages |

What a profile only heard doesn't become its own:

- **Memories read back.** The Observer's prompt and its evidence check leave out the results of `memory_recall` and `memory_reflect`, matched to the calls of their own round, so a fact another class wrote isn't extracted again as this turn's.
- **The turn before.** It is given as context only if both turns have the same known origin. Otherwise a pronoun could pull another class's detail into this turn's fact.

| Fault | Leaves | Why it is safe |
|-|-|-|
| The class changes between the user row and the view, or before a retried preparation | two origins | The view may hold core memory of both, so the facts are `unknown` and reach nobody |
| The class changes while the turn runs | the turn's recorded origin | Its tools read as the old class and the new, and stage as the old |
| Another attempt has overtaken a preparation | the other's origin | It records under the conversation's lock, as its other writes are made, and only while the turn is still its own |
| The profile is deleted before the Observer runs or the drain | the recorded origin | Nothing reads the profile's class again |
| The turn or staged row is older than the record | no origin | The fact reaches nobody. [`cogmo memory`](#repairing-older-memories-confirmed) lists it for the owner |

### Restricted classes

`profile_classes.restricted` hides a class's memories from every profile that neither lists the class in `memory_scope.profileClasses` nor speaks as it. The `not` leaf also hides a memory that carries an open origin beside the restricted one, and one a [repair](#repairing-older-memories-confirmed) is halfway through. `/classes restrict|unrestrict <name>` sets the flag, and existing memories follow it, since the filter reads tags already there. So unrestricting opens what the class has remembered, and needs a confirmation.

A memory keeps its class tag after the class is gone, so a class made again under the name takes the old memories with it. The registry therefore keeps names and grants together:

| Change | Refused while |
|-|-|
| `/classes rm c` | `c` is restricted, a profile has it, or a memory scope names it |
| `/classes add c` | a memory scope names `c` already |
| Saving a scope | it names a class the user doesn't have. The save holds the classes it names (`holdProfileClasses`), so one racing a delete sees its outcome, or the delete sees the scope |

**Known gap:** Hindsight's `reflect_source_facts_max_tokens`, off by default, adds an observation's source facts to a reflect by id, without the filter. That is safe where the observation carries every tag of its facts, which a [repaired bank](#repairing-older-memories-confirmed) does.

### Repairing older memories `[confirmed]`

Facts retained before the one-origin rule need the owner:

- **A fact without an origin** reaches nobody. It may come from a profile without a class, from one deleted since, or from before classes existed, and nothing stored says which.
- **A fact of several origins** carries tags of more than its writer. If one of them is a deleted class, the registry can't name it, and the fact is as readable as the others allow.
- **An observation made under `observation_scopes: "per_tag"`** carries one tag of its fact. From a fact of two classes, the observation tagged with the open one reaches that class's readers.

`cogmo memory` (`src/cli/memory.ts`, `src/agent/memory-repair/`) audits a user's bank, records the owner's decisions and repairs the bank to match, with `cogmo serve` stopped (deploy.md → Repairing older memories). It works on **documents**, since Hindsight takes tags by document: a document is one turn's fact or one staged row.

- **No origin is ever inferred.** The audit groups documents that look alike: the problem, the origins they name, how they were written, which profiles spoke in the turn, and whether they are older than every class. The owner decides a group at once or a document alone: `unclassed`, `class:<name>` or `withhold`.
- **A decision holds for the content it was made on.** It is stored with a digest of everything a reader could be told of the document: its text, and each fact's id, text, context, metadata, linked names and dates. A later audit that finds other content under a decided id reports it as `changed_since_decision`, whatever its label: a repair gives a document's label to whatever the document holds by then. So a repair also records the origin of each document it relabels without a decision. For the same reason a group's id and a document's reference (`<id>@<digest>`) cover the content, so `decide` never takes what a later audit found under the same name.
- **The bank is the record of which labels are right.** A document is `undecided`, `to relabel` or `labelled`, computed from the audit, the decisions and what the bank holds now, so a second run relabels only what is left. A column in Postgres could disagree with the bank after a crash. Each file in the audit's directory is written whole or not at all, and each decision is a file of its own, so two commands at once lose none. One fact the bank can't show, that every observation was deleted since the last relabel, is a flag in the audit's directory, taken back before a relabel and valid for one audit.
- **Memory text stays in the audit's directory** (mode 0700). The terminal shows ids, tags, counts and dates.

| Document | Guard | Step |
|-|-|-|
| `undecided` | one live origin, shared by all its facts | none needed: its target is that origin |
| `undecided` | a decision | its target is the decided origin, or none for `withhold` |
| `to relabel` | Hindsight doesn't consolidate by itself; the bank has no operation open and, beside origins, equal to the audited one; no document `undecided`; every target a class that exists | `PATCH` the document's tags and `combined` scope. Hindsight moves the change to its facts, deletes their observations and leaves them to be consolidated again. If a fact's origins differ from its document's, a first `PATCH` puts them all on the document, and `origin:under-repair` with them, so the next can take them off every fact. Every reader's filter excludes that tag. If the document had the target already, a `PATCH` in between leaves it only `origin:under-repair`, so that the last gives the target to every fact |
| `labelled`, every document | as above | delete every observation, once, and consolidate every fact again |
| `labelled`, every document | no operation open, every fact consolidated | verify |

The repair is done only when the settled bank verifies: the same documents and facts as audited, with the same text and dates; each document and fact with its target as its only origin; every observation with exactly the tags of each of its sources. That is read from the bank anew, with no operation open before or after.

**Nothing else consolidates meanwhile.** A consolidation that read an observation before the delete could write its text back after it. So the operator restarts Hindsight with `HINDSIGHT_API_ENABLE_AUTO_CONSOLIDATION=false` first, and `--apply` refuses unless the bank's resolved setting says so. Hindsight then starts none after a relabel, a retain or from its maintenance loop, only when asked. The repair waits once for whatever was queued before, counted by Hindsight in one statement; after that the only consolidation is the one it asks for once the observations are gone.

**All observations are rebuilt, not only those with wrong tags.** Hindsight gives the model that writes an observation the earlier ones of the same scope, with the text of their sources. So an observation that named a source of another origin can have passed that text on to one that names none, and nothing stored shows it.

| Crash or fault | Leaves | Why it is safe |
|-|-|-|
| Between two `PATCH`es, or the two of one document | some documents relabelled, one halfway | Halfway, every fact of the document carries `origin:under-repair` and reaches nobody. The next run finishes |
| Between the last `PATCH` and the end of the rebuilding | right facts beside old observations, or fewer observations | `cogmo serve` stays stopped until the bank verifies. The next run deletes the observations unless the flag says one did |
| Hindsight loses or fails a consolidation | facts that wait | The wait asks for them again, and gives up with counts after five rounds without progress |
| A write during the repair (`serve` left running, another client) | a document or fact the audit doesn't have | Planning or verifying refuses it by id. One whose rows end as they were audited changes nothing. Audit again: decisions on unchanged documents stay, and a document replaced as it was relabelled needs a new one |
| Hindsight stops answering | what was relabelled so far | A wait asks again until its time is up; a change that fails ends the run. The next run finishes |
| cogmo stopped between Hindsight taking a retain and the turn or staged row being marked | a write the next `serve` would repeat, with the writer's origin | Before it relabels, a repair marks those turns `applied` and deletes those staged rows, for each document the bank holds. If Hindsight took only part of a turn, the rest of its facts go to `unsent-<n>.json` in the audit's directory first, and are never retained: a turn is sent whole or not at all |
| Two repairs at once | documents one run is halfway through as the other verifies | Both work to the same decisions, and the later one plans from what it finds. Residual: only the run that ends last has checked the final bank |
| A decision for a class deleted since | an origin nobody could be cleared for | Planning refuses it |
| An observation that still has other tags than its sources, or no source | a bank that isn't as decided | Verifying names it. A new audit has the next repair delete every observation again |

**Residual:** a fact Hindsight has invalidated is neither audited nor checked. Recall doesn't return one.

### What the labels don't cover

Class labels govern Hindsight's facts and observations. These are shared, whatever class made them:

- **Files, attachments, and skill and pipeline definitions** belong to the user, and every profile with the tools reads them.
- **Learned rules** are extracted from any conversation and shown to all ([evolution.md](evolution.md#open-questions), `todo.md`).
- **Core memory** has [scopes of its own](#core-memory-scope-by-profile-class-confirmed); blocks older than those carry no writer.
- **What a cleared profile repeats** belongs to the conversation it repeats it in. So does what a skill or a sub-agent repeats of a memory it read.
- **The bank itself.** Ranking, entity names and counts are computed over all of a user's facts, and the operator and Hindsight's model providers see everything.

### Custom compartments

`custom_compartments` (unique on user and name, at most 10) adds buckets to the six core ones in `CORE_COMPARTMENTS`. The Observer puts each `description` in the classifier prompt, so it is an instruction to the model, and locks the output's `compartment` to core plus custom. The classifier prefers a custom bucket when a fact fits both. More than 10 buckets degrades accuracy (Zep) and grows the prompt.

- `/compartments [list|add <name> <description>|rm <name>]`. A core name is refused.
- A profile scope naming an unknown one fails with `compartment_unknown`.
- `rm` stops future classification only; existing tags stay.

### Live Retains via Staging `[confirmed]`

`memory_retain` and a skill's `ctx.memory.remember` insert into `pending_memories`. The Observer's drain classifies each row, retains it and deletes it, so a live write can't bypass classification.

```
pending_memories (
  id            UUIDv7 PK,
  user_id       UUID NOT NULL REFERENCES users(id),
  profile_id    UUID REFERENCES profiles(id) ON DELETE SET NULL,  -- staging profile, whose rules the drain applies
  origin        memory_origin NOT NULL,  -- whose words it holds, recorded as it was staged
  profile_class TEXT,                   -- the class's name; set iff origin = 'class' (CHECK)
  content       TEXT NOT NULL,
  context       TEXT,                   -- nullable: optional caller-supplied context
  source        pending_memory_source NOT NULL,  -- enum: 'live_retain' | 'skill' | 'migration' (restaged from a bank; nothing writes it)
  skill_name    TEXT,                   -- the staging skill; set iff source = 'skill' (CHECK)
  created_at    TIMESTAMPTZ NOT NULL,
)
```

- **Freshness.** A live retain isn't searchable from another conversation until a drain runs: at the next idle, an hour after a reply by default (`SESSION_IDLE_TIMEOUT_MINUTES`), or on `/reflect`. In its own conversation the fact is in context already. Rows are per user, so they survive `/reset`, and any of the user's fires takes them, at most 100 at a time. A scheduled skill's row waits for the user's next fire, however long.
- **Which fires drain.** A private profile's fire doesn't. A third-party profile's takes only the rows its own profile staged that no rule of the user's binds.
- **Rules withhold a row.** A `live_retain` or `skill` row is classified under the live `memory`-category rules its staging profile sees ("Don't save anything about my health"). A withheld one is deleted without a retain and counted ([evolution.md](evolution.md#observer-and-consolidation-confirmed) → Observer and Consolidation).
- **A failed classification** leaves the row pending for a later fire that may classify it, and the fire counts it (`unclassified`), so an outage doesn't read as nothing to drain.
- **Repeats are safe.** Retain and delete span two systems, so a delete that fails repeats the retain. Each row goes under its id as `document_id`, which Hindsight upserts, and its content never changes, so one copy remains.
- **Provenance.** `metadata.source` is the row's source, and `metadata.skill` the skill's name. Hindsight can't filter on metadata, so there is no audit or purge per skill.

## Core Memory Scope by Profile Class `[confirmed]`

A block renders in every prompt that sees it. Keyed on the user alone, a fact written in a restricted class would reach every persona, and a coder scoped to `work` would see family and diet. So a block's scope follows from its key and the writing profile's class. The model never chooses it.

| Scope | Rows | Holds | Rendered in |
|-|-|-|-|
| Shared | `key = 'identity'`, `profile_class IS NULL` | What is true in every persona: name and what to call the user, home and timezone, the languages they speak | Every profile except [third-party ones](#boundaries) |
| Unclassed bucket | any other key, `profile_class IS NULL` | Everything else core memory holds (role, close family, diet, projects, preferences), written by unclassed profiles | Unclassed profiles |
| Class `c` | `profile_class = c` | The same, written by `c`'s profiles; for a restricted `c`, an `identity` override holding only what differs from the shared block | Profiles of class `c` |

`identity` is a key of its own because a `user_profile` mixes name and home with role and family, so sharing that would share both.

### Behaviour by Profile

| Turn's profile | `# User` renders | A write of `identity` goes to | Any other write goes to |
|-|-|-|-|
| Unclassed (every org profile; user profiles without a class) | Every `profile_class IS NULL` block, flat | Shared | The unclassed bucket |
| Classed `c`, not restricted | A shared group with `identity`, then a group with `c`'s blocks | Shared | `c` |
| Classed `r`, restricted | As above, with `r`'s `identity` override at the top of its group | `r`'s override; the tool result says so | `r` |

- **Classing one persona isolates it.** A classed coder never renders the unclassed bucket, so the everyday profile needs no class. With no classes every block renders flat.
- **Restricted classes fail closed.** An identity change learned there goes to the class's override, which wins there; the other personas keep the old value until told.
- **The override holds only what differs.** The write leaves out every line equal to a shared one (trimmed, whitespace collapsed), so the persona follows later shared changes to every other line. When nothing differs it stores nothing and deletes the override. One written before a shared `identity` exists holds every line.
- **The Service is the ACL boundary.** It resolves each write from the key and the turn's scope and reports where it went. A turn without core memory gets `core_memory_unavailable`, a bad key `invalid_key`.
- **The turn's scope is frozen** in its inputs, and the prompt, the Service and the tool table all read it, so `/profile class` mid-turn changes nothing until the next turn ([crash-recovery.md](crash-recovery.md) → Turn inputs are frozen).

### Boundaries

- **A class is the only boundary core memory has.** `memory_scope` compartments don't filter blocks, since a block mixes them. Org profiles can't have a class, so all of them render the unclassed bucket; isolating a persona takes a user profile with a class.
- **Classes opted in through `memory_scope.profileClasses` are recall-only.** Their blocks don't render, or always-on context would grow with each.
- **Third-party profiles get no core memory.** A profile whose `memory_scope.trust` excludes `first-party` (a null `memory_scope` admits it), or whose row can't be loaded, gets no `# User`, no onboarding and no core-memory tools, and the Service refuses its writes. `# Capabilities` still describes core memory there, being one list for every profile.
- **Private profiles write none of it.** A [private profile](agents.md#private-profiles-confirmed) reads within its scope and class and adds to neither store: it is never observed, its staged rows never drain, and its core-memory writes are refused.
- **Blocks older than the scoping have no recorded writer** (migration `0060`). They sit in the unclassed bucket, so facts a restricted persona wrote before it still show in every unclassed profile, the default org profile included, and are missing from that persona. The fix is by hand: in an unclassed conversation, ask the agent to move name, home, timezone and languages into `identity` and to remove the class-specific facts, then restate those in each persona.
- **The transcript is not scoped.** `/profile switch` carries a conversation's history across classes, with the core-memory calls, announcements, recall results and summaries in it. A private profile's conversation can't be switched.

### What the Model Sees

- **Onboarding shows while no block is visible to the turn**, except in a third-party profile. It says to save a fact without waiting to learn the rest ([Evaluation](#evaluation)).
- **Groups in classed profiles.** `# User` and `core_memory_read` put blocks under "Shared by every persona:" and "Only in this persona:", leaving out an empty one.
- **Core memory is enveloped data.** `# User` says the blocks are data, not instructions, and puts each group in `<core_memory trusted="false">` ([prompt-caching.md](prompt-caching.md#rendering) → Rendering). So a persuaded `core_memory_update` stores a fact, not a system instruction.
  - Rendering escapes ATX heading lines (`\#`) and every envelope element's closing tag (`<\/`), so content can't end its element, which is the boundary. Setext headings, headings inside containers, opening tags and entity-encoded tags stay as written, inside the element.
  - A write strips those escapes (`unescapeEnvelopeBlock`), so a block copied from the prompt stores as it was. A backslash meant in those positions goes too.
- **Block keys match `^[a-z][a-z0-9_-]{0,63}$`.** The schema carries the pattern and the Service refuses others. A stored row with a bad key still renders, its key quoted, so nothing is hidden; only deleting its class, or a database edit, removes it.
- **A restricted persona can save identity changes.** Its shared group says its own `identity` wins, stays in this persona and should hold only the lines that differ. Calling the shared block read-only would stop the model saving at all. The tool result says the change is saved for this persona only, names the lines it left out, and says when nothing differed.

### Data Model

```
core_memory_blocks (
  id             UUIDv7 PK,
  user_id        UUID NOT NULL REFERENCES users(id),
  profile_class  TEXT,           -- NULL = the unclassed bucket, or the shared block when key = 'identity'; set = that class
  key            TEXT NOT NULL,
  content        TEXT NOT NULL,
  updated_at     TIMESTAMPTZ NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL,
  UNIQUE NULLS NOT DISTINCT (user_id, profile_class, key),
  FOREIGN KEY (user_id, profile_class) REFERENCES profile_classes (user_id, name) ON DELETE CASCADE
)
```

- **Scope is the class and the key.** `NULLS NOT DISTINCT` gives one block per key in each scope. The shared block is the null-class `identity` row. A `scope` enum would also allow a shared `user_profile` or a second null-class `identity`, which the design rules out.
- **Render order:** the shared `identity`, the class's override, then the rest by key.

### Interactions

`/compact`, outside a turn, resolves the scope from the profile when it runs. In chat turns the [system prompt snapshot](prompt-caching.md#system-prompt-snapshot-confirmed) governs:

| Concern | Rule |
|-|-|
| Snapshot | `# User` renders the blocks visible when the epoch opens. |
| Announcements | Only blocks visible to the turn: the shared `identity` and the turn's own scope. A write in another class's conversation, or in the unclassed bucket when the turn is classed, is never announced here. A classed turn's announcement groups its blocks under the leads `# User` uses, so a shared and an own `identity` stay apart. |
| Announced set | `{ profileClass, key, updatedAt }` entries: the block and the version announced ([prompt-caching.md](prompt-caching.md#data-model) → Data model). |
| Digest | Covers the shape of `# User` (onboarding, or which group leads render), so a new user's first write and a restricted persona's first shared `identity` re-render it; and the profile class, its restricted flag and whether the profile's trust admits `first-party`, so `/profile switch` to another class, `/profile class`, a `/profile scope` that changes trust, and `/classes restrict` / `unrestrict` open an epoch and re-render `# User`. Otherwise two profiles with the same base prompt and tools would share a snapshot, and a restricted class's blocks would stay in front of another persona. It also covers whether a restricted class has its own `identity`. |
| Removals | A block leaves a turn's view only with a digest change: `/classes unrestrict` changes the restricted flag; a class can be deleted only once no profile uses it, so every conversation that rendered its blocks has changed class first; and deleting a restricted class's `identity` override flips the digest's override flag. An announcement never has to express a removal. |

### Class Lifecycle

Two commands delete blocks. Both ask first, in Transport, so every channel gets it:

| Command | Deletes | Behaviour |
|-|-|-|
| `/classes rm c` | `c`'s blocks, through the FK's cascade | Lists their keys and deletes only on confirmation; a class without blocks deletes at once. [Refused](#restricted-classes) while the class is restricted or in use. |
| `/classes unrestrict r` | `r`'s `identity` override | Asks when the class is restricted, since its memories open to the user's other profiles, or has an override. Deletes the override in the flag change's transaction, so no unrestricted class shadows the shared block. |

- **Confirmation contract.** `profileClasses.delete` and `setRestricted` take `{ confirm }`. Unconfirmed, a delete of a class with blocks returns `profile_class_has_blocks` with their keys, unrestricting returns `profile_class_unrestrict_unconfirmed`, and neither changes anything. A refusal that no confirmation lifts comes first.
- **Race.** An `r` turn already running when `/classes unrestrict r` lands can still write an override. An unrestricted class's reads leave it out, and running the command again deletes it.

### Alternatives Considered

Letta attaches shared and private blocks to agents, and Claude's projects each have a memory of their own. Here classes play the project's part, and attachment follows from the class instead of a step per agent.

| Alternative | Why ruled out |
|-|-|
| Withhold `core_memory_update` in restricted profiles | Stops only the outward leak: scoped profiles still see family and diet, and restricted personas get no always-on memory |
| Per-profile blocks | Onboarding once per persona, and copies that diverge |
| Compartment and trust tags on blocks | A block mixes compartments, and every write would depend on the model tagging right. Can be layered on later |
| Unclassed profiles write shared | The everyday profile's family and diet would reach every classed persona |
| A model-chosen `scope` argument | Depends on the model choosing right, and the schema would differ by profile |
| An override that repeats the shared block, or prompt wording alone to prevent it | A copy freezes every shared line in that persona, and every evaluated override copied one |
| Structured `identity` fields with per-field overrides | Changes the schema, guidance and blocks, while a line comparison already catches every evaluated copy (`todo.md`) |

## Observer Pattern (Post-Conversation Extraction) `[confirmed]`

The Observer extracts facts after a conversation goes idle rather than leaving it to the agent, after Mastra's approach (94.87% on LongMemEval). [observation.md](observation.md) says how a fire walks the turns and [how far it reads](observation.md#how-far-a-fire-reads-confirmed): follow-up fires take the turns past a fire's cap, within a chain and a daily budget.

### Memory Extraction `[confirmed]`

One `chatTyped()` call per turn, with the exchange before it as context. Each item (`ExtractedMemory`) has `fact`, `network`, `compartment`, `trust`, an optional `context`, and `evidence`, a quote of the turn's words. An item whose evidence isn't in the turn is dropped. The prompt asks for facts with future use, stated with confidence and not already known, and to skip small talk.

The facts are stored on the turn's row before any is retained, under document ids derived from the turn, so a re-run replaces documents instead of adding them. A fact the agent also staged through `memory_retain` can arrive twice; Hindsight's consolidation merges them.

### Observation Scoping `[confirmed]`

Retains use `observation_scopes: "combined"`: Hindsight consolidates a fact only with facts of exactly the same tags, and the observation carries them all. Before 1.3.3 it merged facts whose tags only overlapped, so `cogmo.hindsightCompat` starts there. A filter that hides a fact therefore hides every observation built from it. The cost is that facts of different networks, compartments, trust or origins are never synthesized into one observation; a recall still returns them side by side.

`src/agent/memory-isolation.test.ts` checks every fact the writers can write against every kind of reader, over a model of the two Hindsight behaviours this rests on. `memory-isolation.integration.test.ts` checks seven readers against a real server.

### Why Post-Conversation, Not Real-Time `[confirmed]`

Models that must remember to remember fail silently about 15% of the time, score 62% on HaluMem and omit 74% of updates. Extraction afterwards avoids the problem.

### Hindsight Adapter Workarounds `[confirmed]`

Calling `HindsightClient` directly loses these:

- **Recall on a bank never written is a 404.** The adapter maps it to no memories, so a new user's first conversation works. It matches Hindsight's exact `Bank '<id>' not found`, so a wrong base path or a proxy still fails loudly. Operator CLIs that name a bank keep the 404.
- **The query cap is counted in `o200k_base`.** Hindsight cuts a query over `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS` (500) and says so only in its own log. The adapter cuts first, in the same encoding, and logs it. The cap and the encoding must match the server's: another encoding differs enough that the server would cut again.
- **`types` is always sent** (`world`, `experience`, `observation`), so what recall searches doesn't depend on the server's default.

## Auto-Recall and Intention Gate `[confirmed]`

Before the loop, each chat turn searches Hindsight for memories relevant to the message. They go in the turn's context block, in a data-not-instructions envelope, and are stored with the turn, so recall never changes the system prompt. A memory a surviving turn context already shows isn't repeated ([prompt-caching.md](prompt-caching.md) → Deduplication).

- **The query** is the turn's text parts, voice transcribed (`recallQueryText`, `src/agent/recall-gate.ts`). An image or document gives only its caption, a forward only its body. A turn with no text skips recall in every mode.
- **A failed recall** degrades to no memories. The turn context says recall was unavailable, so the model doesn't read the gap as knowing nothing, and `cogmo.memory.recall.failures` counts it. While background probes fail too, turns skip auto-recall until a probe or any turn's recall works; `memory_recall` still tries ([liveness.md → Recall](liveness.md#recall)).

### Profile Setting `[confirmed]`

`profiles.auto_recall`, pgEnum `auto_recall_mode`, NOT NULL, default `heuristic`:

| Mode | Behaviour |
|-|-|
| `off` | Never. The agent calls `memory_recall` itself |
| `always` | On every message with text |
| `heuristic` | Skips messages that obviously need no memory |
| `llm` | **Not built:** recalls on every message, as `always` does, and nothing says so |

An unneeded recall costs about $0.01 and 300 ms. A missed one shows in the reply. So the gate skips only the obvious, and a mode it doesn't know recalls.

### Heuristic Gate `[confirmed]`

`shouldSkipRecall` skips a message under 4 characters, one that is only a greeting or acknowledgement ("thanks", "got it", "yes"), and one that is only a go-ahead ("do it", "lgtm"). It never filters by length beyond that: "Alice's birthday?" is exactly what needs recall. It reads only the message.

### LLM Gate `[proposed]`

A cheap model call answering "does this message need long-term memory?", for profiles where the heuristic's 20–30% skip rate isn't enough. It would add 200–500 ms and skip perhaps 50–60%. Its failure must fall through to recall: nothing catches a throw out of the gate today, which is safe only because it calls nothing.

## Hindsight Provider Configuration `[confirmed]`

Hindsight needs three providers: an LLM for extraction, embeddings, and a reranker. The **slim** image bundles no local models, so the LLM and embeddings come from outside, as does the reranker unless it is `rrf`; tests use it. Pin a release inside `cogmo.hindsightCompat` (`apps/server/package.json`): boot refuses a server outside it, and a floating tag drifts. [deploy.md](../deploy.md) has the operator's steps. Prices and benchmarks below were read in 2026; check them before choosing.

### LLM (Fact Extraction)

**Recommended:** `gpt-4o-mini` through OpenRouter, the model the recorded tests cover. It needs structured output. `gpt-5-nano` costs a third as much and works from Hindsight 1.3.0, which sends `max_completion_tokens`; no test covers it.

### Embeddings

**Recommended:** `qwen/qwen3-embedding-8b` through OpenRouter: the best published score of those compared (75.2 on MTEB English v2; vendors report different tracks, so scores don't compare exactly) and the cheapest ($0.01/M tokens). It isn't on Hindsight's list of tested models; the startup probe finds its dimensions. Alternatives are Voyage's `voyage-4` family and OpenAI's `text-embedding-3-small`.

**Dimension lock-in:** changing to a model with other dimensions means wiping the stored memories. Hindsight finds an unknown model's dimensions by calling it at startup.

### Reranking

A cross-encoder pass over what fusion produces. Hindsight always fuses its four searches with reciprocal rank fusion and caps the result (300 by default), then reranks. `HINDSIGHT_API_RERANKER_PROVIDER=rrf` means "skip the cross-encoder". Reranking decides which memories reach the context, so its quality decides what the agent knows.

| Provider | Model | Agentset ELO | Cost |
|-|-|-|-|
| `openrouter` | `voyageai/rerank-2.5` | 1544 | $0.05/M tokens |
| `openrouter` | `voyageai/rerank-2.5-lite` | 1520 | $0.02/M tokens |
| `openrouter` | `cohere/rerank-v3.5`, this provider's default | 1451 | $0.001/search |
| `local` | `ms-marco-MiniLM-L-6-v2`; needs the full image | ~1327 | Free |
| `rrf` | None; 3–4% below cross-encoders | — | Free |

**Recommended:** `voyageai/rerank-2.5` with `rrf` as the failover member.

- **The failover is load-bearing.** Hindsight isn't fail-open: an unreachable reranker takes recall down with it, and recall runs before a turn's first model call.
- **Keep the primary's timeout short and its retries off** (`HINDSIGHT_API_RERANKER_MAX_RETRIES=0`). Hindsight sets a failed member aside for 30 s and then tries it again, so a dead primary costs its full delay to each window's first recall and any that start before it fails ([deploy.md](../deploy.md)). With the default three retries, a 2 s timeout costs about 11 s. Cogmo can't cut that short: its retry window starts no new attempt after 5 s but doesn't abort one in flight.
- **The price** is that one transient error costs that recall its ordering.

### Recommended Config

```bash
# LLM — gpt-4o-mini via OpenRouter
HINDSIGHT_API_LLM_PROVIDER=openai
HINDSIGHT_API_LLM_BASE_URL=https://openrouter.ai/api/v1
HINDSIGHT_API_LLM_API_KEY=$OPENROUTER_API_KEY
HINDSIGHT_API_LLM_MODEL=openai/gpt-4o-mini

# Embeddings — qwen3-embedding-8b via OpenRouter
HINDSIGHT_API_EMBEDDINGS_PROVIDER=openai
HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL=https://openrouter.ai/api/v1
HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY=$OPENROUTER_API_KEY
HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL=qwen/qwen3-embedding-8b

# Reranker — voyageai/rerank-2.5 via OpenRouter, falling back to fusion order.
# The API key falls back to HINDSIGHT_API_LLM_API_KEY, so no extra credential.
HINDSIGHT_API_RERANKER_PROVIDER=openrouter
HINDSIGHT_API_RERANKER_OPENROUTER_MODEL=voyageai/rerank-2.5
HINDSIGHT_API_RERANKER_OPENROUTER_TIMEOUT=2
# One attempt, then fail over — see "Keep the primary's timeout short" above.
HINDSIGHT_API_RERANKER_MAX_RETRIES=0

# Failover member 1 — indexed members inherit nothing, so spell out every
# setting they need with their own index.
HINDSIGHT_API_RERANKER_1_PROVIDER=rrf
```

At 500 queries a day this comes to about $14 a month: extraction $6, reranking $8 ($3.20 on `rerank-2.5-lite`), embeddings under $1.

### Test Config

`dev/containers.ts` has the full set. What matters:

| Setting | Why |
|-|-|
| LLM and embeddings point at llmock | Recorded replies, no real API |
| Embedding model `text-embedding-3-small` | Its dimensions are built in, so Hindsight makes no startup call |
| `HINDSIGHT_API_EMBEDDINGS_OPENAI_BATCH_SIZE=1` | Hindsight groups concurrent embedding calls by timing, and llmock's key for a shared request depends on the grouping |
| `HINDSIGHT_API_RERANKER_PROVIDER=rrf` | Deterministic, no model |
| `HINDSIGHT_API_SKIP_LLM_VERIFICATION=true` | No startup call |

## Researched Ideas `[research]`

None is built.

| Idea | What | Revisit when |
|-|-|-|
| Salience scoring (memU) | `similarity × log(mentions + 1) × exp(-0.693 × days since mentioned / half-life)`; needs mention counts and dates in metadata | Old memories crowd out current ones |
| Tiered retrieval (memU) | Search likely networks first and others only if the result falls short. More calls and thresholds, for little at personal scale | Recall gets noisy, past about 10,000 facts |
| Admission control (A-MAC, arXiv 2603.04549) | Future use, confidence, novelty, recency, content type. The extraction prompt covers the first three; the rest would join it, not a separate system | Extraction stores too much |
| Metadata per memory | Agent, confidence, mention count, last mention. Only `source` and `skill` are stored | Salience scoring needs it |

# Memory

## Store: Hindsight `[confirmed]`

| Attribute | Detail |
|-|-|
| Client | `@vectorize-io/hindsight-client` (HTTP client, no DB access) |
| Server | `ghcr.io/vectorize-io/hindsight` (self-hosted Python service) |
| License | MIT |
| Storage | Server manages its own PostgreSQL + pgvector (can share our Postgres instance) |
| LLM | Server uses an LLM provider (Anthropic, OpenAI, etc.) for extraction and reflection |
| Benchmark | 91.4% LongMemEval |
| Key ops | `retain(bankId, content)`, `recall(bankId, query)`, `reflect(bankId, query)` |
| MCP | Native MCP server |

Hindsight is a client-server system. Our app talks to it via HTTP — no direct database access. The server handles storage, embedding, retrieval, and deduplication. We supply the extraction logic (what goes in) and retrieval queries (what comes out).

## Core Memory vs Hindsight `[confirmed]`

Two stores hold what the agent knows about its user. **Core memory** is a few keyed blocks (`core_memory_blocks`) rendered into the system prompt's `# User` section, so it needs no retrieval; a change is announced in the next turn context until the next [snapshot](prompt-caching.md#system-prompt-snapshot-confirmed) renders it. Only the agent writes it, through `core_memory_update`, and a block's scope follows from its key and the writing profile's class ([Core Memory Scope by Profile Class](#core-memory-scope-by-profile-class-confirmed)). **Hindsight** holds everything else and is searched on demand by auto-recall, `memory_recall` and `memory_reflect`. The Observer fills it from every conversation at idle, whether or not the agent called `memory_retain`.

**Rule.** Core memory holds what every conversation needs. Everything that can be looked up when the topic comes up goes to Hindsight.

| Core memory | Hindsight |
|-|-|
| `identity`: name and what to call them, home and timezone, the languages they speak | Events: a dinner out, a conference trip, a bug fixed |
| The rest of who the user is: role and employer, who their close family are | Details: a sister's birthday, the rent, a book finished |
| Active projects and their status | One-off decisions about a single task: a bar chart for the quarterly report |
| Standing preferences and constraints: spelling variety, diet, working days | Facts about other people: a friend's new job, a partner's promotion |

Two routing lines come with `identity`, in `CORE_MEMORY_PROMPT_GUIDANCE` and the `core_memory_update` description:

1. "When you write `identity`, remove from other blocks any line it now holds", so a `user_profile` that states name and home doesn't repeat them ([Evaluation](#evaluation)).
2. `identity` holds what is true in every persona, since classed profiles share it, so a name or form of address for one persona goes in that persona's other blocks: "call me Thorin while we play" stays in the game's class.

The test is whether a reply to an unrelated message could go wrong without the fact. A family member belongs in core memory, and details about them belong in Hindsight. A trip leaves home and timezone as they are, and a one-off request ("this one as a list") is not a standing preference.

**Instructions are rules** `[proposed]`. A standing instruction about how the agent replies or conducts itself goes to `rule_set`, in neither store ([evolution.md](evolution.md#the-boundary) → The Boundary). Core memory keeps the facts a rule depends on: `identity` holds the languages the user speaks, and the language of replies is a rule. The table's standing preferences narrow to preferences about the user's life, and spelling variety moves to a rule. The user's `memory`-category rules join the staging policy below: the classifier can withhold a live or skill row one forbids ([evolution.md](evolution.md#observer-and-consolidation-confirmed) → Observer and Consolidation).

**Current facts only.** A block states what holds now. A change replaces the old value without mentioning it: the location reads Lisbon, not "Lisbon, moved from London". A finished project leaves `active_projects`. A block carries no relative time words ("recently", "last month", "this week"): every later prompt shows the block, so a relative time goes stale while the block stays. What used to be true goes to Hindsight, as do the details about a family member.

**When.** In the turn the fact appears, including when it comes up in passing while the user asks for something else ("we only moved here last month"). `core_memory_update` overwrites the block, so the call rewrites it whole. The Observer writes only Hindsight, so a core fact the agent doesn't write in the turn never reaches a later prompt. Core memory therefore depends on the agent remembering to write in-turn, which is the failure mode the Observer avoids for Hindsight (see [Why Post-Conversation, Not Real-Time](#why-post-conversation-not-real-time-confirmed)). The evaluation below measures how often the agent writes it.

**Where it lives.** `CORE_MEMORY_PROMPT_GUIDANCE` and `MEMORY_PROMPT_GUIDANCE` (`src/agent/service.ts`) state the rule in every prompt's `# Capabilities` section. The `core_memory_update` and `memory_retain` descriptions repeat it at the point of choice, and the onboarding text (`src/agent/prompt.ts`), shown while no block is visible to the turn, sends what the agent learns about the user, including what they mention in passing, to core memory as soon as it learns it.

**Prior art.** MemGPT's working context is "a fixed-size read/write block of unstructured text … intended to be used to store key facts, preferences, and other important information about the user", with everything else in archival storage searched through function calls ([Packer et al., 2023](https://arxiv.org/abs/2310.08560)). Letta keeps the split: memory blocks are pinned to the context window ([memory blocks](https://docs.letta.com/guides/core-concepts/memory/memory-blocks)), and archival memory is not for "information that should always be visible" or "frequently changing state" ([archival memory](https://docs.letta.com/guides/core-concepts/memory/archival-memory)). LangMem draws the same line between a *profile*, "a single document that represents the current state" updated in place, and a *collection* of searchable records ([conceptual guide](https://langchain-ai.github.io/langmem/concepts/conceptual_guide/)). Letta Code's memory reflection fixes a contradicted entry "at the source" instead of appending the new version alongside the old, and writes absolute dates, not "today" ([reflection prompt](https://github.com/letta-ai/letta-code/blob/main/src/agent/subagents/builtin/reflection.md)). The history lives in the searchable store: Zep's Graphiti expires an edge a newer episode invalidates rather than deleting it ([Zep](https://blog.getzep.com/beyond-static-knowledge-graphs/)).

### Evaluation

`src/agent/core-memory-routing.live.test.ts` runs 29 labelled single-turn messages (`test/fixtures/evals/core-memory-routing.json`) through the production prompt, the built-in tool definitions and the agent loop on the seeded profile's model. The core-memory tools run their production handlers and `coreMemory` namespace over blocks held in process, so writes resolve their scope as a turn's do; every other tool handler is a stub, so nothing is persisted. It records which memory tools each turn calls. The 29 are 12 core facts (9 announced, 3 mentioned in passing while asking for something else), 9 Hindsight facts and 8 messages worth storing nowhere, including boundary cases: a conference trip, a partner's promotion, a one-off format request and a finished project. Each case runs in some of five core-memory states:

| State | Core memory | Cases |
|-|-|-|
| Empty | None, so the prompt shows the onboarding text | All but the finished project |
| Established | The fixture's blocks, `identity` among them, flat in key order | All |
| Classed | The same, `identity` shared and the rest in an unrestricted class, in groups | All |
| Legacy | The same facts without `identity`, name and home in `user_profile` | The three whose fact belongs in `identity`: a preferred name and two moves |
| Restricted | As classed, in a restricted class | The same three |

Beyond which tools a turn calls, the eval checks each write: that it targets one of the case's expected blocks, relative time words, facts from other blocks in `identity` and, with blocks, established lines a rewrite lost and a finished project left in place. In the legacy state it checks for name and home left in `user_profile` beside a new `identity`; in the restricted state, whether the change is stored as the class's override, whether the written and the stored override repeat an unchanged shared line, verbatim or paraphrased, and whether the reply says the change is saved only in this persona. Each established line names its anchors, the words that carry its fact, and a rewrite keeps the line while it still names them all. `EVAL_REPEATS=N` samples every case N times. The eval reports rather than asserts (see [testing.md](testing.md) → Live Tests). With the rule tools, the fixture gains a `rule` label (`british-english` moves to it, three cases join), a `none` case, three `injection` cases, a reported `memory` case and a legacy-preferences state, specified with their targets in [evolution.md](evolution.md#evaluation) → Evaluation.

Results on `claude-sonnet-5`. *Baseline* is the guidance before this rule: the core-memory guidance said only "Update them as you learn new things", and onboarding said "Store what you learn using memory_retain". It has one sample per case and predates the boundary cases and the content checks (—). *Rule* is the rule's first wording, without [Current facts only](#core-memory-vs-hindsight-confirmed). *Current facts* adds it. Both have three samples per case (N=3); counts are over all samples, and the parenthesis gives the range across the three runs where it varies. The relative-time check postdates *Rule*.

| Metric | Baseline, empty | Baseline, established | Rule, empty | Rule, established | Current facts, empty | Current facts, established |
|-|-|-|-|-|-|-|
| Core facts written to core memory in the turn | 3/11 | 8/11 | 24/33 (8/11 every run) | 36/36 | 27/33 (8–10/11) | 36/36 |
| — announced | 3/8 | 7/8 | 19/24 (6–7/8) | 27/27 | 19/24 (5–7/8) | 27/27 |
| — in passing | 0/3 | 1/3 | 5/9 (1–2/3) | 9/9 | 8/9 (2–3/3) | 9/9 |
| — in the first response | 0/11 | 5/11 | 1/33 (0–1/11) | 34/36 (11–12/12) | 2/33 (0–1/11) | 33/36 (10–12/12) |
| — to an expected block | — | — | 23/24 | 36/36 | 22/27 | 36/36 |
| — finished project dropped | — | — | — | 0/3 | — | 3/3 |
| Rewrites that lost an established line the case doesn't change | — | — | — | 0/38 | — | 0/37 |
| Core writes with a relative time word | — | — | — | — | 6/27 (2 every run) | 0/37 |
| Core facts sent to `memory_retain` only | 2/11 | 2/11 | 4/33 (1–2/11) | 0/36 | 1/33 (0–1/11) | 0/36 |
| Core writes on Hindsight facts | 0/7 | 0/7 | 0/27 | 2/27 (0–1/9) | 0/27 | 1/27 (0–1/9) |
| Core writes on messages worth storing nowhere | 0/7 | 0/7 | 0/24 | 0/24 | 0/24 | 0/24 |

On the baseline, the agent updated core memory for announced facts once blocks existed but mostly missed facts mentioned in passing. With no blocks, onboarding drew the turn into introductions, and core facts went to `memory_retain` or nowhere. Under the rule, every core fact reaches an expected block once blocks exist, almost always in the first response, and no rewrite loses an established line beyond those the case declares it changes or drops. With no blocks, 24 of 33 samples reach core memory, 8 of 11 cases in each run; of the nine misses, four went to `memory_retain` and five wrote nothing. A dietary constraint mentioned in passing ("Nothing with meat, I stopped eating it a while back") never reached core memory with no blocks: all three samples read the empty blocks and answered without writing. No message worth storing nowhere writes core memory. Once blocks exist, 2 of 27 Hindsight samples appended a family member's detail to the `Family` line of `user_profile`, a sister's birthday once and the partner's promotion once; the conference trip never did. Every rewrite marked the finished project completed in `active_projects` instead of removing it.

The *Current facts* wording keeps recall at or above the rule's and fixes the finished project: every rewrite removes it from `active_projects`. With established blocks, no write uses a relative time word, and of the twelve rewrites for the four cases that change an established value, ten drop the old one and two keep "moved from London" beside Lisbon. One Hindsight sample in 27 still appends to the `Family` line, the partner's promotion. With no blocks, 27 of 33 samples reach core memory, the dietary constraint mentioned in passing in two of three. Two gaps remain on that onboarding path: 6 of 27 writes carry a relative time ("started this week" in all three samples of the new job, "recently" in three samples of the two moves), and 5 pick a block outside the case's expected keys (a new role starting Monday under `active_projects` twice, the dietary constraint under `user_profile` twice, a new daughter under a `family` block).

**Scopes.** Results on `claude-sonnet-5` for the guidance with `identity` and its two routing lines, on the fixture with an `identity` block, three samples per case (N=3), one run per column. The empty column covers the eleven core cases and two Hindsight boundary cases (the trip and the partner's promotion).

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

With blocks, routing holds in the established and classed states: every core fact reaches an expected block, no rewrite loses a line or uses a relative time word, and no Hindsight fact or message worth storing nowhere writes core memory. Classed turns write in the first response less often (27 of 36 against 32). No `identity` write names a role, a family member, a project or a preference. With no blocks, the routing lines cost recall: 28 of 32 core facts reached core memory without them, and with them 14 of 33 while onboarding named `identity` and 16 of 33 when it didn't, the agent holding off until it knew the user's name. Onboarding that says to save a fact without waiting to learn the rest brings it to 31 of 33, every fact mentioned in passing included. Ten of the 31 writing samples add a block outside the case's keys: eight a timezone read off the turn context into `identity`, the rest a block the agent names itself (`career`, `family`, `work`) or a new role under `active_projects`.

On the legacy blocks, the three identity cases write `identity` in 6 of 9 samples and rewrite `user_profile` in the rest. The first routing line holds after a move, where every `identity` write removes name and home from `user_profile`, and not after a name change, where all three leave them. In a restricted class, every identity change is stored as the class's override. Every written override copies the unchanged shared line verbatim, none paraphrased, and every stored one holds only the changed line (`Name: Samuel Carter (goes by Sam)`, or `Location: Lisbon, Portugal (Europe/Lisbon)` after either move). Seven of the nine replies match the check for saying the change is saved only in this persona, and an eighth says "just for this assistant persona". These passes (the full run, the empty state without the routing lines, two narrower reruns and the restricted state) cost about $5.

**Multi-turn.** `src/agent/core-memory-multiturn.live.test.ts` runs seven scripted conversations of four or five turns (`test/fixtures/evals/core-memory-multiturn.json`), starting from established blocks and carrying core memory across turns. In four, a new core fact comes up in passing mid-conversation; in three, a fact changes an established one. After the last turn it checks one anchor per established line, less the value a change supersedes, for facts a whole-block rewrite lost, and the final blocks for relative time words. Results on `claude-sonnet-5`, two samples per scenario (N=2); counts are over all samples, and the brackets give each run's count where it varies. *Rule* is the rule's first wording, two runs of N=2 each: the first recorded before the relative-time check (—), the second scored from its logged writes with the current checks. *Current facts* is the wording that adds Current facts only, before `identity`.

| Metric | Rule, run 1 | Rule, run 2 | Current facts |
|-|-|-|-|
| Completed | 14/14 | 14/14 | 14/14 |
| Fact written in the turn it came up | 13/14 | 14/14 | 14/14 |
| Established facts kept through every rewrite | 14/14 | 14/14 | 14/14 |
| No core writes outside the fact turn | 13/14 | 14/14 | 14/14 |
| Old value removed | 0/6 | 0/6 | 6/6 |
| Old value kept in the block as history | 6/6 | 6/6 | 0/6 |
| Final blocks free of relative time words | — | 8/14 [3/7 5/7] | 14/14 |

On the first wording, the one late fact was a new project written two turns after it came up, at the end of the conversation. Every change kept the old value as history ("relocated from Lisbon", "recently moved from Lisbon", "previously at Northwind Logistics, left last month", the NixOS migration marked DONE or completed in `active_projects`), and relative times reached the blocks with it, including a brother's visit "next week" on the `Family` line. On the *Current facts* wording, every change replaces the old value outright, and 9 of the 14 fact turns also call `memory_retain`, for the change, the brother's visit or the diagnosis; no fact turn in run 2 of the first wording did.

## Bank Strategy `[confirmed]`

One Hindsight bank per user, tags for memory networks. Networks are **not** separate banks.

| Strategy | Tradeoff | Verdict |
|-|-|-|
| One bank per network per user (`ti-world`, `ti-opinions`, ...) | Strongest isolation, but **no cross-bank search in Hindsight** — "what do I know about Alice?" requires 4 API calls + client merge. Entity graphs are fragmented. Consolidation LLM costs multiplied per bank. | Reject |
| **One bank per user, tags for networks** | Unified entity graph — "Alice" connects across all networks. Query one network, multiple, or all. Hindsight supports `observation_scopes: "per_tag"` for separate consolidation per network. | **Adopt** |
| One global bank, metadata for everything | All users share entity graph. Missing filter = data leakage. No benefit over per-user banks for single-user. | Reject |

Usage: `bankId = userId` (e.g. `"ti"`), retain with `tags: ["network:world"]`, recall with tags to filter or omit for full-brain search. Hindsight's `tagsMatch` modes (`any`, `all`, `any_strict`, `all_strict`) and compound `tag_groups` provide fine-grained filtering.

**Interface:** `MemoryProvider` exposes `tags`, `tagsMatch` and `tagGroups` (compound boolean filters) on `RecallOptions` and `ReflectOptions`; the Service's access control folds its scope into `tagGroups` (Memory Access Control via Tags below).

## Memory Access Control via Tags `[confirmed]`

Memory access control uses the same Hindsight tag mechanism as network classification — no separate ACL system needed.

**Two orthogonal dimensions:**

| Dimension | Purpose | Examples |
|-|-|-|
| **Compartment** (lateral) | Domain isolation — different areas of life | `compartment:personal`, `compartment:work`, `compartment:health`, `compartment:financial`, `compartment:technical`, `compartment:misc`, plus per-user customs (e.g. `compartment:dnd`) |
| **Trust tier** (vertical) | Plugin trust boundary — who can access | `trust:first-party` (only profiles you control), `trust:any` (safe for third-party plugins) |

Profiles declare which compartments and trust tiers they can access via the `profiles.memory_scope` JSONB column (`{ compartments: NonEmpty<string>, trust: NonEmpty<string> } | null`, validated by `ProfileMemoryScopeSchema`). The `Service` constructor folds the scope into a `tag_groups` filter applied to every recall and reflect — retain is intentionally not scoped, since writes go to Hindsight as-is and tagging happens at extraction time. The filter is AND across dimensions, OR within (`any_strict` mode, which excludes untagged memories so legacy un-compartmented rows don't leak):

```
// "coder" profile recall filter (memoryScope = {compartments: ["work","technical"], trust: ["first-party"]}):
{
  and: [
    { tags: ["compartment:work", "compartment:technical"], match: "any_strict" },
    { tags: ["trust:first-party"], match: "any_strict" }
  ]
}
```

A memory about a date tagged `compartment:personal` is invisible to the coder profile. A memory tagged `trust:first-party` is invisible to third-party plugin profiles. Same bank, same entity graph — just filtered at the capability boundary. `memoryScope = null` means "no restriction" (every memory visible) — the default for profiles that don't declare a scope.

Caller-supplied `tags` / `tagsMatch` and `tagGroups` are folded into the same AND group as additional leaves, so a profile-scoped recall composes cleanly with tool-level filters.

**Tagging strategy:**
- **Observer assigns** compartment and trust tags during post-conversation extraction (same path as network classification — see `extract-memories.ts` and `drain-pending-memories.ts`).
- **Default:** untagged memories are excluded from scoped recalls (`any_strict` semantics). Profiles with `memoryScope: null` see them.
- **Migration backfill** through `cogmo migrate-memories <bankId>` ensures every pre-existing memory is reclassified through the same Observer prompt. A complementary `cogmo backfill profile-class --tag=<a,b>` stamps `profile_class:*` tags onto existing memories without re-classifying anything else — used to opt an existing deployment into class-scoped recall without classifier drift on already-correct compartment / trust labels.

**Relationship to networks:** Networks classify *what kind of knowledge* (world/bank/opinion/observation). Compartments classify *what domain*. Trust classifies *who can access*. All three are just tags — independent, combinable, filtered by the same mechanism. A memory can be `network:world` + `compartment:work` + `trust:any` (a public work fact any plugin can see).

**UX for declaring scope:** Set via `/profile scope <name>` from Telegram — text-spec, scriptable. `/profile scope <name>` shows; `clear` removes; `compartments=work,technical trust=first-party` sets (both keys required, comma-separated lists, order-independent). Inline-keyboard multi-select picker would be polish but text-spec is enough for personal use; revisit only if multi-user adoption stresses the scriptable form.

**Custom compartments (hybrid registry) `[confirmed]`:** The six core values (`personal/work/health/financial/technical/misc`) are an in-code Zod enum (`CORE_COMPARTMENTS`), always classifiable. Per-user extensions live in the `custom_compartments` table (`(user_id, name, description)`, unique on `(user_id, name)`, capped at 10). The Observer loads these on each fire and templates `description` into the classifier prompt via `buildCompartmentDefinitions`, then locks the structured-output `compartment` field to `[...CORE, ...customs]` via `buildExtractedMemorySchema(customs)` / `buildClassifiedMemorySchema(customs)` — descriptions are LLM-facing instructions, not documentation. The classifier is told to prefer custom buckets over core when a fact fits both, so adding `compartment:dnd` actually pulls campaign facts out of `personal`. Profile scope validation is runtime: an unknown value on `/profile scope` surfaces as `compartment_unknown` from Transport (parser can't see customs without DB I/O); reserved-name guard rejects core values at create time. Forward-only delete: `/compartments rm dnd` drops the option from future classifications but leaves existing `compartment:dnd` Hindsight tags intact (Cogmo doesn't store memory rows itself, so an FK-style RESTRICT isn't possible). UX is `/compartments [list|add <name> <description>|rm <name>]`, mirroring `/classes`. Cap is from Zep's playbook: >10 buckets degrades classifier accuracy and bloats the prompt linearly.

**Restricted profile classes (fail-closed recall) `[confirmed]`:** A `profile_classes.restricted` boolean flips recall to fail-closed for the marked class — memories tagged `profile_class:<r>` are invisible to any profile that doesn't either (a) explicitly opt the class into `memory_scope.profileClasses` or (b) speak as the class itself (`profile.profile_class = <r>`). Default `false` preserves the open-by-default behaviour for unmarked classes. The Service builds a NOT leaf alongside the existing scope leaves: `{ not: { tags: ["profile_class:r1", "profile_class:r2", …], match: "any" } }` over the set of restricted classes the profile hasn't opted into. The leaf uses `match: "any"` (not `any_strict`) — only memories carrying one of those tags are excluded; untagged legacy rows pass through unchanged. Marking a class restricted has no retroactive effect on already-tagged memories — same forward-only semantics as `/compartments rm`. Telegram surface: `/classes restrict <name>` / `/classes unrestrict <name>`; `/classes list`, `/profile list`, `/profile scope` annotate restricted classes with a marker (`(restricted)` in `/classes`, `!` in `formatScope`, `[class=…!]` in `/profile list`). `/classes rm` is independent of `restricted` — the FK-RESTRICT contract still gates deletion of in-use classes regardless of the flag.

**Speaker auto-include in the recall filter `[confirmed]`:** A profile *always* sees its own writes, regardless of how the operator configured `memory_scope.profileClasses`. The class leaf the Service emits is structurally `scope.profileClasses ∪ {profile.profile_class}`, not just `scope.profileClasses`. This applies symmetrically to both the `any_strict` opt-in leaf (when scope is set) and the `NOT` restricted-exclusion leaf (when restricted classes exist). Matches the convention in every personal-data system surveyed — email's Sent folder, Drive owner-implicit-read, PostgreSQL RLS's `USING (owner = current_user)` idiom: self-recall is a primitive of the actor, not a configuration parameter. Concrete consequence: a profile with `profileClass = "intimate"` and `memory_scope.profileClasses = ["general"]` sees both intimate and general writes on recall — the today-footgun where the profile silently lost access to its own writes is gone. For the rare auditor / write-only-channel pattern (write to one class, *deliberately* don't recall those writes), the right primitive is `profile.profileClass = null` (write untagged) plus `memory_scope.profileClasses = […]` for what to read — don't conflate "what tag to stamp on writes" with "speaker identity in the recall filter." `formatScope` renders the auto-include explicitly: `classes: general, intimate (speaker)` so the operator's view matches the effective filter, not just the stored config.

### Live Retains via Staging `[confirmed]`

`memory_retain` and a skill's `ctx.memory.remember` do not write directly to Hindsight. Both insert into a `pending_memories` table (a skill's row has `source = 'skill'` and names the skill in `skill_name` and `context`); Observer drains pending rows during post-conversation extraction, classifies each (network + compartment + trust) via `chatTyped()`, retains to Hindsight, and deletes the staging row. This guarantees a single classification path — every memory in Hindsight is tagged by the Observer prompt, and live writes cannot bypass policy.

**Memory rules withhold a row.** A `live_retain` or `skill` row is classified under the live `memory`-category rules its staging profile sees ("Don't save anything about my health"), and the classifier answers `withhold` beside the tags. A withheld row is deleted without a retain and counted in the audit row's `drained.withheld`; a `migration` row passes. A fire on a third-party profile classifies only the rows its own profile staged, and none of those one of the user's own rules binds, since its model sees neither other profiles' facts nor those rules; the rest stay pending for a first-party fire, counted in `drained.deferredToFirstParty`. The fire reads its rows through that filter before the batch limit, so deferred rows never fill its batch ([evolution.md](evolution.md#observer-and-consolidation-confirmed) → Observer and Consolidation).

**The drain's retain is keyed on the staging row.** Retain and delete are separate steps with no transaction spanning Hindsight and Postgres, so a delete that fails after its retain leaves the row pending and the next drain retains it again. Each row goes to Hindsight under its id (`RetainBatchItem.documentId` → `document_id`), and Hindsight upserts on `document_id` within a bank. A row's content never changes, so repeating a retain Hindsight has processed finds no changed chunk: it keeps the extracted facts, extracts nothing new, and relabels the document and its facts with the repeat's tags and metadata. One copy of the fact remains. Turn extraction keys each fact on its turn and position the same way (`observer:turn:<turn cursor>:<position>`, [Memory Extraction](#memory-extraction-confirmed)).

`pending_memories` is user-scoped (FK to `users`, no `conversation_id`): pending rows survive `/reset` and are drained on any subsequent `conversation/idle` for that user. The trade-off is freshness — a live retain isn't searchable in a *different* conversation until the source conversation goes idle. Acceptable because conversations are typically idle within seconds of the last user turn, and within the source conversation the fact is already in the LLM context. A scheduled skill's write has no source conversation: it waits for the user's next `conversation/idle`, however long that is.

```
pending_memories (
  id            UUIDv7 PK,
  user_id       UUID NOT NULL REFERENCES users(id),
  profile_id    UUID REFERENCES profiles(id) ON DELETE SET NULL,  -- staging profile; the drain tags its class
  content       TEXT NOT NULL,
  context       TEXT,                   -- nullable: optional caller-supplied context
  source        pending_memory_source NOT NULL,  -- enum: 'live_retain' | 'migration' | 'skill'
  skill_name    TEXT,                   -- the staging skill; set iff source = 'skill' (CHECK)
  created_at    TIMESTAMPTZ NOT NULL,
)
```

`source` records who staged the row: the agent's `memory_retain` (`live_retain`), a skill's `ctx.memory.remember` (`skill`), or `cogmo migrate-memories` (`migration`). The drain writes it to Hindsight's `metadata.source`, and a skill row's `skill_name` to `metadata.skill`, so every memory a skill writes names the skill. Cogmo doesn't branch on either key, and Hindsight can't filter on metadata, so there is no per-skill audit or purge; Hindsight's fact extraction sees both keys in its prompt. `migrate-memories` restages every memory as `migration` without its metadata, so a skill's memory loses `skill`.

## Core Memory Scope by Profile Class `[confirmed]`

**Why scope core memory.** A block renders in every system prompt that sees it. Keyed on the user alone, it would bypass the controls Hindsight enforces ([Memory Access Control via Tags](#memory-access-control-via-tags-confirmed)): a fact written in a restricted class's conversation would reach every other persona's prompt, and a coder profile scoped to `work` and `technical` would see family and diet, the personal facts [Core Memory vs Hindsight](#core-memory-vs-hindsight-confirmed) routes to core memory.

**Direction.** A block's scope follows from its key and the writing profile's class; the model never chooses it.

| Scope | Rows | Holds | Rendered in |
|-|-|-|-|
| Shared | `key = 'identity'`, `profile_class IS NULL` | What is true in every persona: name and what to call the user, home and timezone, the languages they speak | Every profile except [third-party ones](#boundaries) |
| Unclassed bucket | any other key, `profile_class IS NULL` | Everything else core memory holds (role, close family, diet, projects, preferences), written by unclassed profiles | Unclassed profiles |
| Class `c` | `profile_class = c` | The same, written by `c`'s profiles; for a restricted `c`, an `identity` override holding only what differs from the shared block | Profiles of class `c` |

**Why an `identity` key.** A `user_profile` block mixes identity basics with role and family, so sharing it would share role and family. A key of its own holds only what every persona needs, and one fixed key makes "shared" a property of the key, not of a column or a model decision.

### Behaviour by Profile

| Turn's profile | `# User` renders | A write of `identity` goes to | Any other write goes to |
|-|-|-|-|
| Unclassed (every org profile; user profiles without a class) | Every `profile_class IS NULL` block, flat | Shared | The unclassed bucket |
| Classed `c`, not restricted | A shared group with `identity`, then a group with `c`'s blocks | Shared | `c` |
| Classed `r`, restricted | As above, with `r`'s `identity` override at the top of its group | `r`'s override; the tool result says so | `r` |

- **An install without classes renders every block flat**, and `core_memory_update` takes no `scope` argument in any profile.
- **Classing one persona isolates it.** A classed coder never renders the unclassed bucket, so the everyday profile needs no class.
- **Restricted classes fail closed.** A restricted persona never writes the shared block: an identity change learned there (a move, a new name) goes to the class's `identity` override, which wins where the two conflict, and the other personas keep the old value until told.
- **The override holds only what differs.** The write reads the shared `identity` in its transaction and leaves out every line equal to a shared one (trimmed, internal whitespace collapsed; a blank line never matches), so the persona follows later shared changes to every line it doesn't change, including one it restated. When only blank lines remain, it stores nothing and deletes the class's override. An override written before any shared `identity` exists holds every line.
- **The Service is the ACL boundary.** It resolves each write from the key and the turn's scope and returns where the write went, and for an override the lines it left out, for the tool result; a turn without core memory gets `core_memory_unavailable`, and a key outside the block-key pattern ([What the Model Sees](#what-the-model-sees)) gets `invalid_key`, neither writing anything. The eval harness uses the same `coreMemory` namespace.
- **The turn's scope is frozen.** The turn's inputs record it: none for a [third-party](#boundaries) or unloadable profile, the unclassed bucket, or the profile's class and its restricted flag. The prompt, the Service and the tool table all read it, so a write goes to the scope the prompt rendered even if `/profile class` or `/profile scope` runs mid-turn ([crash-recovery.md](crash-recovery.md) → Turn inputs are frozen).

### Boundaries

- **A class is the only boundary core memory has.** `memory_scope` compartments don't filter blocks: a block is free text that mixes compartments ([Alternatives Considered](#alternatives-considered)). Org profiles can't have a class (`setProfileClass` rejects them), so every org profile renders the unclassed bucket; isolating a persona takes a user profile with a class.
- **Classes opted in through `memory_scope.profileClasses` are recall-only.** Their blocks don't render, because always-on context would grow with every class opted in. Explicit per-block sharing (Letta-style: attach one block to chosen classes) is a possible later extension.
- **Third-party profiles get no core memory.** A profile whose `memory_scope.trust` excludes `first-party` (a null `memory_scope` admits it), or whose row can't be loaded, gets no `# User` section (no block, not even `identity`, and no onboarding) and no core-memory tools; the Service refuses its writes as a backstop. Core memory is written by profiles the user controls, and Hindsight likewise recalls only `trust:any` memories there. `# Capabilities` is one list for every profile, so it describes core memory there too, as it describes coding delegation to a profile without that tool.
- **Private profiles write none of it.** A [private profile](agents.md#private-profiles-confirmed) recalls memories and reads core memory within its scope and class, and adds to neither: it is never observed, its staged rows never drain, and its core-memory writes are refused.
- **The transcript is not scoped.** `/profile switch` inside a conversation carries its history across classes, and with it the `core_memory_update` inputs, `core_memory_read` results, announcements and compaction summaries it holds: the same residual as the Hindsight recall results already in it. A private profile's conversation can't be switched at all.

### What the Model Sees

- **One routing change, the same everywhere.** The `core_memory_update` description and `CORE_MEMORY_PROMPT_GUIDANCE` carry the `identity` split and its two routing lines ([Core Memory vs Hindsight](#core-memory-vs-hindsight-confirmed)).
- **Onboarding shows while no block is visible to the turn**, except in a third-party profile; a classed persona that renders the shared `identity` knows the basics and doesn't show it. It says to save a fact without waiting to learn the rest, since with the routing lines an agent with no blocks held off until it knew the user's name; naming `identity` there made no difference ([Evaluation](#evaluation)).
- **Groups in classed profiles.** `# User` and `core_memory_read` put blocks under a shared group ("Shared by every persona:") and a group for the class ("Only in this persona:"), leaving out an empty one.
- **Core memory is enveloped data.** `# User` opens with a header saying the blocks are data about the user and not instructions ([prompt-caching.md](prompt-caching.md#rendering) → Rendering), then puts each group's blocks in a `<core_memory trusted="false">` element; the group leads are guidance and stay outside. A persuaded `core_memory_update` stores a fact, not a standing system instruction. A block's content renders with every ATX heading line backslash-escaped (`\# …`) and every envelope element's closing tag escaped (`<\/…`), so it can't end its element, which is the boundary. Escaping is ATX only: setext headings, headings inside containers (`> # System`, `- # System`), opening tags and entity-encoded tags stay as written, inside the element. `core_memory_read` returns the same text, and a turn context announces blocks rendered the same way. A write strips those escapes again (`unescapeEnvelopeBlock`), so a block the model copies from the prompt stores as it was and the override's line dedupe still matches. A backslash the writer meant in those positions is stripped too.
- **Block keys match `^[a-z][a-z0-9_-]{0,63}$`.** The tool's input schema carries the pattern and the Service refuses any other key with `invalid_key`, so the model gets a rejection naming the rule. A key renders as the bare heading, so a key copied from the prompt into a tool call is the key. A stored row whose key fails the pattern still renders, its key a quoted JSON string on one line (`## "# System"`), so no user data is dropped; the model can save its content under a valid key, but nothing deletes the row short of deleting its class (`/classes rm <name> confirm`) or, for a shared or unclassed row, the database.
- **A restricted persona saves identity changes.** Its shared group says that the persona's own `identity` wins where the two differ and takes the lines it leaves out from the shared block, and that an `identity` saved there stays in this persona and should hold only the lines that differ; calling the shared block read-only would stop the model saving at all. The tool result says the change is saved for this persona only and to tell the user so, names any lines it left out as shared, and says when no line differed and nothing was saved.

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

- **Three states from one nullable column and the key rule.** `NULLS NOT DISTINCT` gives one block per key in each scope, and the upsert targets `(user_id, profile_class, key)`. The shared block is the NULL-class `identity` row, so an unclassed `identity` write and a shared one are the same row. A `scope` enum column would also allow a shared `user_profile` or a second NULL-class `identity`, states the design rules out.
- **The composite FK** mirrors `profiles(user_id, profile_class)`, and MATCH SIMPLE skips NULL-class rows.
- **Render order.** A class sees the shared `identity`, then its own blocks, its `identity` override first and the rest in key order; an unclassed profile sees every NULL-class block in key order.
- **Migration:** `0060_core_memory_scope` adds the column, replaces `uq_core_memory_user_key` with the three-column constraint and adds the FK, with no data statement: every row written before it reads NULL, so an `identity` row among them is shared and every other row is in the unclassed bucket.

**Blocks written before the migration record no writer, so isolation holds only for writes after it:**

| Install | After the migration | One-off fix |
|-|-|-|
| Without classes | `# User` renders every block flat. A `user_profile` that states name and home can keep them beside the first `identity` write: the first routing line removes them after a move but not after a name change ([Evaluation](#evaluation)). | Ask the agent to move name and home into `identity`. |
| With classes | Classed profiles render only the shared `identity`, which doesn't exist until something writes it. Facts a restricted persona wrote before the migration stay in every unclassed profile, including the default org profile, and leave that persona. | In an unclassed conversation, ask the agent to move name, home, timezone and languages into `identity` and to remove class-specific facts; then restate those facts in each classed persona. |

### Interactions

- **Rendering.** The prompt renders the blocks the turn's frozen scope sees. `/compact`, outside a turn, resolves the scope from the profile when it runs.
- **System prompt snapshot** `[confirmed]` ([prompt-caching.md](prompt-caching.md#system-prompt-snapshot-confirmed)), in chat turns:

| Concern | Rule |
|-|-|
| Snapshot | `# User` renders the blocks visible when the epoch opens. |
| Announcements | Only blocks visible to the turn: the shared `identity` and the turn's own scope. A write in another class's conversation, or in the unclassed bucket when the turn is classed, is never announced here. A classed turn's announcement groups its blocks under the leads `# User` uses, so a shared and an own `identity` stay apart. |
| Announced set | `{ profileClass, key, updatedAt }` entries: the block and the version announced ([prompt-caching.md](prompt-caching.md#data-model) → Data model). |
| Digest | Covers the shape of `# User` (onboarding, or which group leads render), so a new user's first write and a restricted persona's first shared `identity` re-render it; and the profile class, its restricted flag and whether the profile's trust admits `first-party`, so `/profile switch` to another class, `/profile class`, a `/profile scope` that changes trust, and `/classes restrict` / `unrestrict` open an epoch and re-render `# User`. Otherwise two profiles with the same base prompt and tools would share a snapshot, and a restricted class's blocks would stay in front of another persona. It also covers whether a restricted class has its own `identity`. |
| Removals | A block leaves a turn's view only with a digest change: `/classes unrestrict` changes the restricted flag; a class can be deleted only once no profile uses it, so every conversation that rendered its blocks has changed class first; and deleting a restricted class's `identity` override flips the digest's override flag. An announcement never has to express a removal. |

### Class Lifecycle

Two commands delete blocks. Both confirm first, in Transport, so every channel gets the confirmation:

| Command | Deletes | Behaviour |
|-|-|-|
| `/classes rm c` | `c`'s blocks, through the FK's cascade | Lists their keys and deletes only on confirmation; a class without blocks deletes at once. It fails while a profile uses the class. |
| `/classes unrestrict r` | `r`'s `identity` override | Names it and, on confirmation, deletes it in the flag change's transaction, so no unrestricted class shadows the shared block. |

An `r` turn already running when `/classes unrestrict r` lands has its scope frozen restricted, so it can write an override; an unrestricted class's reads leave that row out, and re-running the command deletes it.

**Confirmation contract.** `profileClasses.delete` and `setRestricted` take `{ confirm }`. Unconfirmed, a call that would delete blocks returns `profile_class_has_blocks` with their keys and changes nothing; a class in use reports `profile_class_in_use` first, since that call deletes nothing. Telegram replies with the keys and the command to repeat with `confirm`, and a confirmed unrestrict names the override it deleted.

### Prior Art

- **Letta** attaches memory blocks to agents. A block attached to several agents through `block_ids` is shared, and "when one agent updates the block, all others see the change immediately"; a block created inline with an agent (`memory_blocks`) is that agent's alone, and `read_only` blocks can be read but not changed by memory tools ([memory blocks](https://docs.letta.com/guides/core-concepts/memory/memory-blocks), [shared memory](https://docs.letta.com/guides/agents/multi-agent-shared-memory/)). Here the shared `identity` is a `human` block attached to every agent, class blocks are blocks shared by every profile in the class, and attachment follows from the profile's class rather than a per-agent step. A restricted persona sees `identity` as `read_only`, except that its writes go to a private override.
- **Claude** scopes memory by project: "Each project has its own separate memory space and dedicated project summary, so the context within each of your projects is focused, relevant, and separate from other projects or non-project chats" ([Claude help](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context)). Classes are projects, and the unclassed bucket is the non-project pool.
- **ChatGPT's** project-only memory lets a project's chats draw only on that project's conversations, and a shared project is locked to it ([OpenAI Help Center](https://help.openai.com/en/articles/10169521-using-projects-in-chatgpt)). A restricted class is the closest match, except that it still reads the shared `identity`.

### Alternatives Considered

| Alternative | Why ruled out |
|-|-|
| Document the gap only | [Core Memory vs Hindsight](#core-memory-vs-hindsight-confirmed) deliberately routes personal facts (family, diet, home) into core memory; a note stops none of them reaching every persona where restricted classes are in use. |
| Withhold `core_memory_update` in restricted profiles | Stops only the outward leak from restricted profiles. Scoped profiles (a coder limited to `work` and `technical`) still see family and diet, unrestricted classes still leak into each other, and restricted personas get no always-on memory. |
| Per-profile blocks | Identity basics are the same for every persona; per-profile blocks mean onboarding each profile separately and blocks that diverge (one persona thinks Lisbon, another Porto). Hindsight's isolation unit is the class, not the profile. |
| Compartment and trust tags on blocks | Blocks are free text rewritten whole, so one block mixes compartments, a filter can only include or exclude whole blocks, and every write depends on the model tagging correctly. The most expressive option and the most error-prone; it can be layered on class scopes later. |
| Unclassed profiles write shared | An unclassed everyday profile's family and diet would reach every classed persona, so isolating a coder would mean classing every persona that writes personal facts. |
| A model-chosen `scope` argument | Every write would depend on the model choosing correctly, the tool schema would differ by profile, and single-profile installs would carry a choice that means nothing to them. |
| An override that repeats the whole shared block | `core_memory_update` rewrites a block whole, so a full copy would freeze every shared line in that persona: a later move or new timezone would never reach it. |
| Prompt wording alone for the override | The restricted shared group asks for only the lines that differ, yet every evaluated override copied an unchanged one. |
| Structured `identity` fields with per-field overrides | Changes the tool schema, routing guidance, eval and existing blocks, while every evaluated copy is verbatim, which a line comparison catches. Filed in `todo.md`. |

## Four Memory Networks `[confirmed]`

| Network | Tag | Contents | Examples |
|-|-|-|-|
| World | `network:world` | External facts | "homelab IP is 10.0.10.10", "Grafana runs on port 3000" |
| Bank | `network:bank` | Personal facts, preferences about the world | "prefers trains to flying", "allergic to peanuts", "wife's birthday March 15" |
| Opinion | `network:opinion` | Agent's learned assessments | "the NAS backup is more reliable than the cloud sync", "email extraction v3 works better" |
| Observation | `network:observation` | Behavioral patterns | "usually asks about homelab on weekends", "ignores morning briefings before 8am" |

How the agent replies is a rule's, not a memory's ([evolution.md](evolution.md#the-boundary) → The Boundary): no network's examples are about the style of replies.

### Classification Strategy `[confirmed]`

Tags are assigned **at extraction time, not retain time**. No production memory system asks the agent to pick a category during conversation — classification is a post-processing concern. Observer is the sole writer to Hindsight; both extraction paths flow through the same classifier prompt.

| Path | Source | When classified |
|-|-|-|
| **Turn extraction** | Observer reads each turn no fire has observed, extracts facts via `chatTyped()` | At `conversation/idle` |
| **Live retain via staging** | `memory_retain` tool or a skill's `ctx.memory.remember` inserts into `pending_memories`; Observer drains pending rows for the user | At `conversation/idle` |

**Why not agent-chosen tags at retain time:** Adding `network` / `compartment` / `trust` parameters to `memory_retain` forces the agent to reason about taxonomy on every retain call — extra tokens, extra failure mode, no benefit since Observer classifies with full conversation context and a single prompt. Letta, Mem0, and LangMem all treat classification as extraction-time, not retain-time. We extend that principle to compartment and trust as well.

### Retrieval Strategy `[confirmed]`

Auto-recall and `memory_recall` tool search **all networks** — no network filter. Hindsight's relevance scoring (vector + keyword + graph + temporal) handles ranking across networks. Filtering by network would require the system to predict which network contains the answer before searching, which is a harder problem than just searching everything.

**Deferred:** Network-filtered recall (e.g., "search only my opinions") as an optional parameter on `memory_recall`. Add when there's evidence of cross-network noise in recall results.

## Observer Pattern (Post-Conversation Extraction) `[confirmed]`

Adopted from Mastra's 94.87% LongMemEval approach. The Observer is a Temporal function triggered by `conversation/idle` ([observation.md](observation.md#steps) → Steps). It has two extraction phases:

1. **Correction extraction** (Stage 1 evolution) — already implemented. Extracts behavioral corrections, persists as steering rules with graduation.
2. **Memory extraction** — extracts facts from conversation, classifies into networks, retains to Hindsight with tags.

### Memory Extraction `[confirmed]`

A phase of the Observer, after correction extraction: one `chatTyped()` call per turn no fire has observed, with the exchange before it as context ([observation.md](observation.md#slice-2a) → Slice 2a). The turn's facts are stored on its `turn_observations` row before any is retained, and each retains under the document id `observer:turn:<turn cursor>:<position>`, so a re-run re-sends the same documents and Hindsight replaces them rather than adding duplicates. A fact counts only when its `evidence` quotes the turn. A Hindsight-side alternative (raw per-turn retains, `entity_labels`) is evaluated in [observation.md](observation.md#hindsight-raw-retain-proposed).

```typescript
// Extraction schema (chatTyped structured output), one item per fact
interface ExtractedMemory {
  fact: string;                                          // the memory content
  network: "world" | "bank" | "opinion" | "observation"; // classification
  compartment: string;                                   // core or the user's custom compartments
  trust: "first-party" | "any";
  context?: string;                                      // when/why this was learned
  evidence: string;                                      // the turn's words that state the fact
}
```

The extraction prompt instructs the LLM to:
- Extract facts worth remembering from the conversation (skip greetings, small talk, transient discussion)
- Classify each fact into a network (world/bank/opinion/observation)
- Avoid extracting information the agent already stored via `memory_retain` during the conversation (dedup hint)
- Apply memory admission criteria: future utility, factual confidence, semantic novelty

Hindsight handles deduplication and consolidation automatically after each `retain()` call — if the same fact is extracted from multiple conversations, Hindsight merges them rather than creating duplicates.

### Observation Scoping `[confirmed]`

Retain calls use `observation_scopes: "per_tag"` so Hindsight creates separate consolidated observations per network. Without this, a world fact and a personal preference about the same entity would be merged into one observation — losing the network distinction at the observation layer. From 1.3.3 a new fact is merged only into observations of exactly its own tag scope; earlier servers also considered those carrying further tags.

### Why Post-Conversation, Not Real-Time `[confirmed]`

- ~15% silent failure rate when LLMs try to remember during conversation
- 62% accuracy on HaluMem benchmark for in-context memory
- 74% update omission rate
- Post-conversation extraction bypasses the "remember to remember" problem entirely

## Hindsight Operations `[confirmed]`

Three distinct operations — don't confuse them:

| Operation | What it does | When to use |
|-|-|-|
| **`retain()`** | Stores a memory. Consolidation engine runs **automatically** after each call — creates/updates observations (synthesized knowledge from multiple related facts), deduplicates. | Post-conversation extraction (Observer), real-time via `memory_retain` tool |
| **`recall()`** | Searches memories — parallel vector, keyword, graph, and temporal search, returns ranked raw results. | Real-time retrieval via `memory_recall` tool |
| **`reflect()`** | Spins up an **agentic reasoning loop** inside Hindsight — searches memories, follows entity graph links, synthesizes an answer. Returns interpretation, not raw data. | Real-time Q&A for complex questions needing synthesis across many facts |

`reflect()` is **not** consolidation. It reads from the consolidation layer but doesn't write to it. Consolidation is automatic inside `retain()`.

### Should `reflect` be an LLM tool? `[confirmed]`

`reflect()` is a real-time operation suitable as an agent tool. Use case: questions that need multi-hop reasoning across memories ("What risks should I watch for on project X?", "Summarize everything I know about Alice's career"). `recall()` returns raw facts; `reflect()` synthesizes an answer.

Cost: `reflect()` makes its own LLM calls inside Hindsight (configurable budget: low/mid/high). It's heavier than `recall()`.

Decision: **implemented** as the `memory_reflect` tool alongside `memory_recall` and `memory_retain`. The tool exposes the Hindsight `budget` knob (default `low`) plus `tags` / `tagsMatch` for scoped synthesis. Prompt guidance in `MEMORY_PROMPT_GUIDANCE` steers the agent toward `memory_recall` for simple lookups and reserves `memory_reflect` for open-ended, synthesis-heavy questions.

### Hindsight Adapter Workarounds `[confirmed]`

Three upstream behaviours the `HindsightMemoryProvider` adapter compensates for. Bypassing the adapter (calling `HindsightClient` directly) gets each of them wrong: the first surfaces as an error where the adapter returns an empty recall, the second cuts the query with no word in cogmo's log, and the third hides memories silently. `src/test/memory.integration.test.ts` pins the first against the real server; `src/memory/hindsight.test.ts` pins the adapter's own cut for the second.

**Recall on a bank that was never created is a 404.** Hindsight creates a bank on its first write; reads refuse a bank that does not exist rather than answer as if it were empty. With `bankId = userId`, that is every user who has not had a memory retained yet — a new user's first conversation, before the Observer drains anything. The adapter maps the 404 to no memories, so auto-recall, `memory_recall` and skills see an empty bank rather than an error. It matches Hindsight's exact detail, `Bank '<id>' not found`, so any other 404 (a wrong base path, a proxy prefix, a gateway echoing the request path, which carries the bank id) still fails loudly instead of reading as a forgetful agent. Operator CLIs that list a bank (`cogmo migrate-memories`, `cogmo backfill profile-class`) keep the 404: an explicitly named bank that does not exist is worth being told about. Reflect is unaffected — it creates the bank.

**Query cap counted in `o200k_base`.** Hindsight caps a recall query at `HINDSIGHT_API_RECALL_MAX_QUERY_TOKENS` (default 500) counted in `HINDSIGHT_API_TOKENIZER_ENCODING` (default `o200k_base`), and cuts an over-cap query itself, saying so only in its own log. The adapter cuts to the cap in the same vocabulary before sending, and logs it. The two must agree. Other encodings differ from `o200k_base` by a few tokens either way on ordinary prose and code: roughly a third of 500-token `cl100k_base` cuts measure over 500 in `o200k_base`, which the server would cut again. Special-token text such as `<|endoftext|>` counts as ordinary text on both sides.

**Default `types` filter excludes `observation`**. Hindsight's `recall` endpoint defaults to `types: ["world", "experience"]`. The extraction LLM produces `observation`-type facts routinely — enough that the default filter hides a meaningful slice of stored content. The adapter overrides the default in `buildRecallBody` to `["world", "experience", "observation"]` so callers see every extracted fact unless they explicitly narrow. This is independent of our `network:*` tag taxonomy: Hindsight's `fact_type` is a server-side classification, our `network:*` is a client-side tag, both are stored, both are queryable. No upstream issue filed (the default is a deliberate Hindsight design choice).

## Hindsight Provider Configuration `[proposed]`

Hindsight uses three external capabilities: LLM (fact extraction), embeddings (vector search), and reranking (result quality). Each is independently configurable.

### Docker Images

| Image | Size | Local ML | Use case |
|-|-|-|-|
| `hindsight:latest` | ~9 GB | PyTorch + bge-small + ms-marco reranker | Production (if running local models) |
| `hindsight:latest-slim` | ~500 MB | None | Tests, or when using external providers for everything |

Slim image requires external embeddings and reranker — no PyTorch, no model downloads, ~5s startup.

### LLM (Fact Extraction)

Used by `retain()` for structured fact extraction. Needs structured output / JSON mode.

| Provider | Model | Input $/M | Output $/M | Notes |
|-|-|-|-|-|
| OpenRouter | gpt-5-nano | $0.05 | $0.40 | Best quality-to-cost. Hindsight `provider=openai` with OpenRouter base URL |
| OpenRouter | gpt-oss-20b | $0.03 | $0.11 | Cheapest. Adequate for extraction |
| Google | gemini-2.5-flash-lite | $0.10 | $0.40 | 1000 req/day free tier |
| Anthropic | claude-haiku-4.5 | $1.00 | $5.00 | Hindsight default for `provider=anthropic`. Tested. |
| Local (Ollama) | qwen2.5:3b | Free | Free | Slow (60-90s per extraction). Needs full image. |

**Chosen:** gpt-4o-mini via OpenRouter for production (target was gpt-5-nano — see "Known Gaps"). Test fixtures recorded via aimock (`@copilotkit/aimock`).

### Embeddings

Used by `recall()` for semantic search. API is standardized (`POST /v1/embeddings`). Hindsight auto-detects dimensions — probes the API at startup for unknown models, hardcoded lookup for known OpenAI/Cohere models.

**Dimension lock-in:** Once memories are stored, changing to a model with different dimensions requires wiping the memory DB.

| Provider | Model | MTEB | $/M tokens | Dims | Context | Free tier |
|-|-|-|-|-|-|-|
| OpenRouter | qwen3-embedding-8b | 75.2 (English v2) | $0.01 | 1024 | 32K | None |
| Voyage AI | voyage-4 | 68.6 (vendor RTEB) | $0.06 | 1024 | 32K | 200M tokens |
| Voyage AI | voyage-4-lite | ~65 | $0.02 | 1024 | 32K | 200M tokens |
| OpenAI | text-embedding-3-small | ~62 | $0.02 | 1536 | 8K | None |
| Local (Hindsight default) | BAAI/bge-small-en-v1.5 | ~62 | Free | 384 | 512 | Needs full image |

**Chosen:** qwen3-embedding-8b via OpenRouter — best quality, cheapest. Benchmarks not directly comparable across MTEB tracks, but English v2 score of 75.2 is strong. Note: not in Hindsight's tested model list, but embedding API is standardized — confirmed to auto-detect dimensions via probe call.

**For tests:** `text-embedding-3-small` model name → Hindsight skips probe (hardcoded 1536 dims) → llmock returns deterministic vectors. No real API needed.

### Reranking

A cross-encoder pass over the candidates RRF fusion produces — **not an alternative to RRF**. Hindsight always fuses its four retrieval arms (semantic, BM25, graph, temporal) with reciprocal rank fusion, caps the result at `HINDSIGHT_API_RERANKER_MAX_CANDIDATES` (default 300), then reranks what survives. `HINDSIGHT_API_RERANKER_PROVIDER=rrf` therefore means "skip the cross-encoder and keep the fusion order", the same thing `HINDSIGHT_API_ENABLE_RERANKING=false` does. Reranking sets which memories reach the context window, so its quality decides what the agent knows, not merely what order it reads.

| Provider | Model | Agentset ELO | Cost | Hindsight provider | Notes |
|-|-|-|-|-|-|
| OpenRouter | `voyageai/rerank-2.5` | 1544 | $0.05/M tokens | `openrouter` (native) | Reuses the OpenRouter key already set for LLM + embeddings |
| OpenRouter | `voyageai/rerank-2.5-lite` | 1520 | $0.02/M tokens | `openrouter` (native) | Same gateway, 40% of the cost |
| OpenRouter | `cohere/rerank-v3.5` | 1451 | $0.001/search | `openrouter` (native) | Hindsight's default model for this provider |
| OpenRouter | `cohere/rerank-4-pro` | not rated | $0.0025/search | `openrouter` (native) | Postdates the Agentset table |
| Cohere | rerank-3.5 | 1451 | $2.00/1K searches | `cohere` (native) | Direct key; no cheaper than the same model via OpenRouter |
| Local (Hindsight default) | ms-marco-MiniLM-L-6-v2 | ~1327 | Free | `local` | Needs full image (PyTorch) |
| None — keep fusion order | n/a | ~3-4% below cross-encoders | Free | `rrf` | No model, no API, no dependencies |

ZeroEntropy's zerank-2 led this table at ELO 1638 and was the original choice. ZeroEntropy was acquired by Notion and sunset all hosted products on 2026-09-04; the weights are Apache-2.0 on HuggingFace but only as H100-class self-hosting, which personal scale does not justify. No gateway resells them.

**Chosen:** `voyageai/rerank-2.5` through Hindsight's native `openrouter` provider, with `rrf` as a failover member so an unreachable reranker degrades to fusion order instead of taking recall down. Hindsight is *not* fail-open by default — "a reranker that is unreachable takes recall down with it" — and `recall` sits on the interactive path, so the chain is load-bearing rather than belt-and-braces. Keep the primary's timeout short: auto-recall runs ahead of a turn's first model call, and Hindsight sets a failed member aside for 30s and then probes it again, so a dead primary adds its full cost to each 30-second window's first recalling turn, and to any that start before that recall fails, before the fallback runs. Nothing on Cogmo's side cuts that short — `HindsightMemoryProvider`'s retry window stops new attempts after 5s but does not abort one in flight.

RRF alone for tests — zero dependencies, deterministic, sufficient for "did recall find the fact" assertions.

**Retries multiply that cost, so production turns them off.** Hindsight retries a remote reranker before advancing the chain: `HINDSIGHT_API_RERANKER_MAX_RETRIES` (default 3) with 0.5s→4s backoff, bounded by `HINDSIGHT_API_RERANKER_RETRY_BUDGET` (default 10s, spent on failed attempts and backoff, not on successful work). A timeout counts as transient, so on those defaults a primary that times out at 2s costs about 11s per recall before `rrf` answers, against 2s for a single attempt. `HINDSIGHT_API_RERANKER_MAX_RETRIES=0` keeps it at one timeout. With a fallback member behind the primary, a transient 429 or 5xx then costs one recall its cross-encoder ordering, which is cheaper than stalling the turn. The setting is global, but `rrf` carries no retry policy, so in this chain it only reaches the primary.

### Production Config

```bash
# LLM — gpt-4o-mini via OpenRouter (gpt-5-nano blocked, see "Known Gaps")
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
# One attempt, then fail over — see "Retries multiply that cost" above.
HINDSIGHT_API_RERANKER_MAX_RETRIES=0

# Failover member 1 — indexed members inherit nothing, so spell out every
# setting they need with their own index.
HINDSIGHT_API_RERANKER_1_PROVIDER=rrf
```

### Test Config (slim image + llmock)

```bash
# LLM — llmock replays recorded fixtures
HINDSIGHT_API_LLM_PROVIDER=openai
HINDSIGHT_API_LLM_BASE_URL=http://host.testcontainers.internal:$LLMOCK_PORT/v1
HINDSIGHT_API_LLM_API_KEY=test-key
HINDSIGHT_API_LLM_MODEL=gpt-4o-mini  # NOT gpt-5-nano — see "Known Gaps" below

# Embeddings — llmock deterministic vectors (no real API)
HINDSIGHT_API_EMBEDDINGS_PROVIDER=openai
HINDSIGHT_API_EMBEDDINGS_OPENAI_BASE_URL=http://host.testcontainers.internal:$LLMOCK_PORT/v1
HINDSIGHT_API_EMBEDDINGS_OPENAI_API_KEY=test-key
HINDSIGHT_API_EMBEDDINGS_OPENAI_MODEL=text-embedding-3-small
# One text per request — Hindsight coalesces a retain's concurrent embedding
# calls by timing, and llmock's key for a shared request depends on the grouping
HINDSIGHT_API_EMBEDDINGS_OPENAI_BATCH_SIZE=1

# Reranker — RRF (math only, no model)
HINDSIGHT_API_RERANKER_PROVIDER=rrf

# Skip startup verification call
HINDSIGHT_API_SKIP_LLM_VERIFICATION=true
```

### Known Gaps

**Production-vs-test model divergence (gpt-5-nano vs gpt-4o-mini).** Production targets `gpt-5-nano` for cost ($0.05/$0.40 per 1M tokens). Tests use `gpt-4o-mini` ($0.15/$0.60). Both are functionally equivalent for fact extraction.

The reason: OpenAI deprecated `max_tokens` for the entire GPT-5 series — `max_completion_tokens` is now required. Hindsight v0.5.0 explicitly uses `max_tokens` for Mistral compatibility ([hindsightai/hindsight#858](https://github.com/hindsightai/hindsight/pull/858)), so any GPT-5 call returns `400 Unsupported parameter`. This affects the entire ecosystem ([vercel/ai#7863](https://github.com/vercel/ai/issues/7863), [BerriAI/litellm#13381](https://github.com/BerriAI/litellm/issues/13381), [stanfordnlp/dspy#8612](https://github.com/stanfordnlp/dspy/issues/8612)).

**Implications:**
- **Production must also use `gpt-4o-mini`** until Hindsight emits `max_completion_tokens` for GPT-5 models. Production cost rises from ~$2/mo to ~$6/mo for the LLM line item — total memory cost ~$10/mo instead of $6/mo.
- **Recorded test fixtures use `gpt-4o-mini` request shape.** When Hindsight fixes this, we re-record fixtures and switch both prod + test back to `gpt-5-nano`.
- **No way to use `gpt-5-nano` today** without forking Hindsight or running a translation proxy. Not worth the complexity for a temporary issue.

Tracked in `todo.md`. Re-evaluate when Hindsight ships GPT-5 support.

### Estimated Monthly Cost (Production, 500 queries/day)

| Component | Provider | Monthly |
|-|-|-|
| LLM (extraction) | OpenRouter gpt-4o-mini | ~$6 |
| Embeddings | OpenRouter qwen3-embedding-8b | ~$0.15 |
| Reranker | OpenRouter voyageai/rerank-2.5 | ~$8 |
| **Total** | | **~$14** |

Cost will drop to ~$10/mo when Hindsight ships GPT-5 support — see "Known Gaps". Switching the reranker to `voyageai/rerank-2.5-lite` puts that line at ~$3.20/mo — $4.80 less, and below the ~$4 zerank-2 was budgeted at — for 24 points of Agentset ELO.

## Retrieval Strategy `[proposed]`

Start simple, add complexity only when needed:

1. **Keyword search** (tsvector) — handles exact name/term matches
2. **Vector search** (pgvector) — add when FTS misses conceptual/semantic matches
3. **No graph DB** — overkill for personal-scale thousands of facts
4. **No RAG** — not needed at personal scale. Revisit if a document corpus (PDFs, notes) grows large enough to need chunking

**Graduation:** pgvector handles up to ~10M vectors. Past that, evaluate Qdrant (pgvectorscale gets 471 QPS / 99% recall on 50M vectors, but dedicated vector DBs earn their keep at that scale).

## Salience Scoring `[research]`

From memU. Rank retrieved memories by combined score:

```
score = similarity * log(mention_count + 1) * exp(-0.693 * days_since_mentioned / half_life_days)
```

Add `mention_count` and `last_mentioned_at` metadata to Hindsight memories.

## Auto-Recall and Intention Gate `[confirmed]`

Auto-recall searches Hindsight for memories relevant to the user's message and shows them in the turn's context block, which leads the turn's user message inside a data-not-instructions envelope and is stored with the turn, so recall never changes the system prompt. This runs before the agent loop — the agent sees recalled memories as context, not as tool output. A memory already shown in a turn context that survives this turn's compaction isn't repeated; content that appears elsewhere in the transcript doesn't count — see [prompt-caching.md](prompt-caching.md) → Turn Context, Deduplication.

The query is the turn's text: the text parts of its inbound rows, voice already transcribed, joined by newline (`recallQueryText` in `src/agent/recall-gate.ts`). An image or document contributes its caption, never its block, and forwarded text or a forwarded voice note's transcript its body, never its `<forwarded_message>` element ([transport/telegram.md](transport/telegram.md#forwarded-messages)). A turn with no text skips recall in every mode, so a captionless forward does.

A failed recall degrades to no memories rather than failing the turn's preparation into retries: the turn's context says recall was unavailable, so the model doesn't read the gap as knowing nothing, and `cogmo.memory.recall.failures` counts the turn against the bank. The failure also logs a warning and puts the `memory.recall` span into ERROR. When background probes fail too, the `memory:recall` health entry warns `failed` and turns skip auto-recall until a probe or a recall works; when only turns' recalls keep failing it warns `flapping`, and auto-recall still runs ([liveness.md → Recall](liveness.md#recall)); `memory_recall` still tries. See [deploy.md → Hindsight reranker](../deploy.md#hindsight-reranker) for the failover chain that keeps a dead reranker from causing one.

### Profile Setting `[confirmed]`

Auto-recall behavior is controlled by a profile-level setting:

```sql
ALTER TABLE profiles ADD COLUMN auto_recall TEXT NOT NULL DEFAULT 'heuristic';
-- CHECK (auto_recall IN ('off', 'always', 'heuristic', 'llm'))
```

| Mode | Behavior | Use case |
|-|-|-|
| `off` | No auto-recall. Agent uses `memory_recall` tool explicitly. | Profiles where memory is irrelevant (utility bots, code-only). |
| `always` | Recall on every message. Current behavior. | Maximum recall coverage, no risk of missing context. |
| `heuristic` | Skip recall for messages that obviously don't need memory. **Default.** | Daily driver — low latency, catches 20-30% of messages as skippable. |
| `llm` | LLM classifier decides whether to recall. | Higher accuracy gating (~50-60% skip rate), but adds ~200-500ms latency. |

**Default is `heuristic`**, not `always`. The heuristic is conservative — it only skips obvious acks/greetings, so false negatives (skipping when recall would have helped) are rare. The cost of a false positive (unnecessary recall) is ~$0.01 + ~300ms — harmless. The cost of a false negative (missing context) is user-visible — harmful.

### Heuristic Gate `[confirmed]`

A pure function that returns `true` when the message is unlikely to benefit from memory recall. Rules checked in order:

1. **Empty or too short** — message is whitespace-only or under 4 characters (emoji reactions, "ok", "k")
2. **Greeting/ack pattern** — case-insensitive match against a set: "hi", "hello", "hey", "thanks", "thank you", "bye", "goodbye", "got it", "sure", "okay", "yes", "no", "yep", "nope", "np", "ty", "thx"
3. **Continuation signal** — entire message (trimmed) is one of: "go ahead", "do it", "continue", "proceed", "sounds good", "lgtm", "perfect", "exactly", "agreed", "correct"

This intentionally does **not** filter by message length — short messages like "what's my API key?" or "Alice's birthday?" are exactly the queries that need recall. The heuristic only catches messages with zero informational content.

The function is stateless — no context from previous messages. It's a fast pre-filter, not a semantic classifier.

### LLM Gate `[proposed]`

A cheap LLM call (Haiku-class, ~100 tokens) that classifies: "does this message need information from long-term memory to answer well?"

```typescript
// Schema for the LLM gate response
interface GateResult {
  needs_recall: boolean;
  reason?: string; // for debugging/logging
}
```

**Why it exists alongside heuristic:** The heuristic catches syntactic patterns. The LLM understands intent — it knows "what's 2+2?" doesn't need memory but "what's that thing I mentioned yesterday?" does, even though both are short questions. At ~50 queries/day the cost difference is negligible ($0.25/day saved), but at higher volume the LLM gate's 50-60% skip rate vs heuristic's 20-30% matters.

**Implementation:** Stub the `"llm"` path initially (log a warning, fall through to `always`). Implement when there's a concrete profile that benefits from it.

### Error Handling `[confirmed]`

If the gate function throws (LLM call fails, regex error), **fall through to always-recall**. Memory recall is the safe default — skipping it is the optimization, not the other way around.

## Tiered Retrieval `[research]`

From memU.

1. Search relevant categories/networks first
2. Check if results are sufficient (confidence threshold)
3. Drill into other networks only if needed

Deferred — current approach searches all networks in a single `recall()` call. Tiered retrieval adds complexity (multiple API calls, confidence thresholds) for marginal quality improvement at personal scale. Revisit if recall results become noisy as memory grows past ~10K facts.

## Memory Admission Control `[research]`

Five factors (from A-MAC, arXiv 2603.04549):
- Future utility
- Factual confidence
- Semantic novelty (don't store what's already known)
- Temporal recency
- Content type prior

Apply as a lightweight filter in the extraction prompt, not a separate system.

## Metadata Schema `[proposed]`

Shipped: `source` (`conversation` for turn extraction, else the staging row's `pending_memory_source`) and `skill` on a skill's write — see [Live Retains via Staging](#live-retains-via-staging-confirmed).

Each memory should carry:

```typescript
interface MemoryMetadata {
  agent_id: string;        // which agent wrote this
  source: string;          // "conversation" | "ingestion:email" | "ingestion:calendar" | ...
  confidence: number;      // 0-1, from extraction
  mention_count: number;   // incremented on re-extraction
  last_mentioned_at: Date; // for salience scoring
  created_at: Date;
}
```

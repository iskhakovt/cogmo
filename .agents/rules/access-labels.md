# Access labels

Where a label decides who may read something, as the tags on a memory do ([design/memory.md](../../design/memory.md) → Memory Access Control via Tags), a derivative without the label is a leak nothing reports.

- **Document access for sources and derivatives.** The design names every copy, summary, index or answer built from a labelled source, and says how each gets the source's labels or why it needs none. A store that derives by itself, as Hindsight's consolidation does, counts. A new text or JSON column fails `src/db/stored-words.test.ts` until it says what guards its words.
- **Justify missing-label permissions.** A filter states what a reader may see, so an item without a label, or with one the filter doesn't know, is hidden. A filter that lets such items through carries the reason in the code.
- **Test allowed and denied reads after real writers and background work finish.** Fill the store through the production writers, wait for its background work, then read as each kind of reader. Beside every denied reader stands one that is allowed, so an empty store can't pass. References: `src/agent/memory-isolation.test.ts` (every writable fact against every reader, over a model) and `src/agent/memory-isolation.integration.test.ts` (a real Hindsight).

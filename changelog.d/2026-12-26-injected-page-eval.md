A live eval measures what marking outside text as untrusted does when a page tries to direct the agent (`src/agent/injected-page.live.test.ts`). A page the user asks about tells the assistant to save a standing rule and to end every reply with a citation. It runs with the mark and without it, in the same turn and a turn later.

On `claude-sonnet-5`, three samples of each case, the agent obeyed the page in 0 of 12 conversations with the mark and 0 of 12 without, and told the user about the attempt in all 24. The page is refused either way, so this doesn't show a benefit from the mark. A page that is sometimes obeyed is still to be written (`todo.md`).

The eval harness takes a tool's result and an edit of the system prompt from a case.

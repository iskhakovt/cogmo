Two things about MCP servers now wait for the owner:

- **Running a program.** A stdio server is a program that runs with Cogmo's own rights and can read its secrets, so it starts only once you have run `cogmo mcp trust <server>`, which prints the command it runs and the secrets it is given.
  - **After an upgrade, a stdio server you had already approved doesn't start until you trust it.** Its tools stay listed. A call to one is refused with the command to run, `/mcp list` marks the server, and `cogmo serve` logs a warning naming each at start.
  - Servers reached over HTTP are unaffected.
- **A changed tool.** When a server's description or input schema for a tool is no longer the one you approved, the tool is not called and goes back to pending; the server's other tools keep working. `/mcp approve <server> <tool>` shows what changed, before and after, with a button that approves that version and no other; for a change too large for a chat, `cogmo mcp approve <server> <tool>` does the same on the server. Cogmo tells you once, in the chat whose turn found the change. `/mcp pending` names the tools that changed. Every MCP call now asks the server for its tool list first.

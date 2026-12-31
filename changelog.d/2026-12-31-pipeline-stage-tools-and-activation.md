**Pipelines run only what you activated, with only the tools you were shown.**

- **You activate a pipeline by a tap.** The agent can only ask: Cogmo posts the whole preview with an Activate button, tied to that exact version. If the pipeline was defined again since, the button is refused. From a chat without buttons, `cogmo pipeline activate <name>` prints the preview and a code on the server, and activates with `--code`.
- **The preview shows everything a stage gets**, its tools and the full schema of a JSON output included.
- **A stage without a tool list can only read:** the time, your memories, core memory and stored files. Everything else, web search included, has to be listed.
- **Tools from tool servers, and skills, are in a stage only by their exact name.** A pattern such as `mcp__github__*` no longer covers them.

**After the upgrade**, pipelines you already have follow the same rules, so some stages lose tools. Cogmo tells you once, in a private chat, which pipelines and stages those are. To give a stage a tool back, ask for the pipeline to be defined again and say which tools it needs.

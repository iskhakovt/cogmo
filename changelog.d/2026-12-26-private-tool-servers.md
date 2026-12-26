A tool server can be marked private with `cogmo mcp private <server>`, for data only some profiles may see (design/integrations/mcp.md → Private servers; steps in deploy.md → A private tool server).

- **Its tools go only to a private profile that names it**, by a tool's name or a pattern such as `mcp__mail__*`. `*` and other patterns never offer them. The command lists the profiles that get the tools and those they are withheld from, and `cogmo profile tools` warns when a profile that isn't private names a private server.
- **Its secrets go to no skill.** `ctx.secrets.get` refuses a secret the server's config names, even one the skill's manifest declares.
- `/mcp list` shows the mark. Only removing the server takes it off.

Migration `0139` adds `mcp_servers.private`, false for every existing server, which changes nothing for them. An older release ignores the mark.

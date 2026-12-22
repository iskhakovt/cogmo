**Each provider's API key has a secrets row of its own.** The row was named `<provider name>_api_key`, so a provider named `fal` or `tavily` overwrote that tool's key, and an LLM and an image provider of one name overwrote each other's. Rows are now `llm_provider:<name>` and `image_provider:<name>`; the built-in fal provider keeps `fal_api_key`. A migration copies each key to its new row and points the provider at it.

**Check your keys after upgrading** if an LLM and an image provider share a name, an LLM provider is named `fal`, or any provider is named `tavily`: a key that was already overwritten can't be recovered and has to be entered again.

The old rows stay, so a skill or MCP server that reads one by name keeps the key as it was at the upgrade. `web_answer` still uses the key of an LLM provider named `openrouter`; an image provider of that name, added after the upgrade, no longer gives it one.

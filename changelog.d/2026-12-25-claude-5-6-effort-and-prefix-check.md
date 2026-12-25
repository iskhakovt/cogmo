**Claude Sonnet 5.6 and Opus 5.6.** A routing row can set the effort its Claude model runs at: `cogmo model set claude-sonnet-5-6 --provider <name> --effort high`, or `--effort` on `cogmo model add`; `--clear-effort` returns to the model's default. It covers every call for the model, takes effect on restart, and applies to Anthropic providers only. A row without one sends the same request bytes as before the column existed. Both 5.6 models default to `medium`, where Sonnet 5.5 defaults to `high`. Migration `0132_model_effort` adds the nullable `model_providers.effort`.

A provider's `prefixMismatchBehavior` reaches every model Anthropic lists as running the prefix check: Fable 5.2 and 5.1, Mythos 5.2 and 5.1, Opus 5.6 and 5.5, Sonnet 5.6 and 5.5, and Haiku 5.5.

A structured reply Anthropic ends with `schema_enforcement_failed` is discarded and requested again within `chatTyped`'s one retry, and a structured reply's JSON is read from its last text block.

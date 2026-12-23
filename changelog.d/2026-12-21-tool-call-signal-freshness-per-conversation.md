Tool calls carry a cancel signal and the turn's id, and handlers that wait on a request (object storage, memory, web, MCP, skills, image and LLM calls) pass the signal to it. Nothing aborts the signal while the turn runs on Inngest.

File read state is kept per conversation, and per skill run outside one: a read in one conversation no longer opens a write in another. `write_file` over bytes identical to the stored file succeeds without a prior read and without a second upload. `start_pipeline` called outside a retrying context opens an unkeyed run instead of one keyed by a random uuid.

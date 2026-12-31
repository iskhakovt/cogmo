Eight npm minor updates: `@anthropic-ai/sdk` 1.25.0, `openai` 7.82.1, `@aws-sdk/client-s3` 3.1197.0, `mockttp` 4.8.0, `@tanstack/react-router` 1.172.1, and `@copilotkit/aimock` 1.62.0, `@vitejs/plugin-react` 6.4.0 and `knip` 6.58.0 for development.

The Anthropic adapter reads the new stop reason `server_timeout` as a cut-off reply, like `max_tokens`: in a turn the text is kept and marked as cut off and a tool call at the end doesn't run, and `chatTyped` refuses the reply. Anthropic sends it only to a request that enables `resumption`, which cogmo doesn't.

`mockttp` 4.8.0 gives the skills egress proxy a 30-second limit on reading a TLS hello, and certificates for IP addresses in tunnels without a server name.

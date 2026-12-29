When an HTTP MCP server has ended a conversation's session, as by restarting, the conversation carries on in a new one. The server answers the old session with 404 without running the call, so Cogmo opens a new session and runs the call once more; a second failure goes to the model. The conversation's other calls answered 404 share the new session, and other conversations keep theirs until their own call is answered 404. An ended session doesn't count against the server's health.

A result the repeated call gets tells the model that what earlier calls set up in the old session, such as open pages or logins, may be gone.

No other failure repeats a call: after a timeout, a lost connection or a 5xx, the tool may have run. A server that answers an unknown session with 400 isn't recognized, since a 400 has other causes.

Removing a server or shutting down while a stdio server's failed handshake is being cleaned up waits for its process to exit, or to be sent SIGKILL if it ignores SIGTERM.

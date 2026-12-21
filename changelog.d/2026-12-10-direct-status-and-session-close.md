Direct clients read an accepted message's status at `GET /api/direct/messages/{inboundMessageId}` (pending, running, answered with the reply, or failed with its kind) and start a new conversation with `DELETE /api/direct/sessions/{address}`, both by the client's bearer token and scoped to its own addresses.

A transaction retried on a serialization failure is logged by its error name and SQLSTATE. The warning used to quote the failed statement with its bound parameters, which for these routes include a session address.

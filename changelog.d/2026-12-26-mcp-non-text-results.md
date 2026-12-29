A tool on an MCP server can answer with something other than text, and the agent gets a true account of it.

- **A link to a resource** arrives as its title, address, type and description. A `data:` address is cut to its media type.
- **An embedded text resource** arrives as its text.
- **An image, audio clip or file** is named with its type and size. Its bytes are left out, though text the server wrote passes as it is, and Cogmo adds, in its own words outside the untrusted element, that the agent can't see it and the user hasn't been sent it.
- **An error** that carries only such content says what it carried.

Text in the same result is kept, in order. Showing an MCP server's image to the agent, or sending it to the user, is still to come (`todo.md`).

A turn that ends early tells the truth about what it did:

- A repeated tool call whose result was lost may have taken effect, so it doesn't end the turn as a stuck loop unless the tool only reads, and the model keeps reading that the call may have happened.
- When the model refuses to write the explanation of a degraded turn, the user gets the fixed explanation instead of the text the refusal cut off.
- A turn that runs out of iterations logs `agent.degrade` with the reason `iteration_cap`.

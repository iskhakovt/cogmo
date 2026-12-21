A chat reply's delivery is a `reply_deliveries` row per session and part (text, voice), written in the transaction that completes the turn. Each owed row is sent in its own retried step; one that runs out of attempts is recorded `failed`, and the turn still completes and announces the reply.

A session whose stream failed at its finish now receives the reply's media as well as its text. Speech is synthesized per voice session, a failed voice send is retried instead of dropped, and the note for a reply too long for voice goes only to the voice session.

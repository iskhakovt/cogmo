A chat reply's delivery is a `reply_deliveries` row per session and part (text, voice), written in the transaction that completes the turn. Each owed row is sent in its own retried step; one that runs out of attempts is recorded `failed`, and the turn still completes and announces the reply.

A session whose stream failed at its finish, or carried nothing, now receives the reply's text and the media its stream did not send. A session closed since the reply was planned receives nothing. Every text part is sent before any voice part, and a media-only reply no longer sends an empty text first on Telegram. Speech is synthesized per voice session, a failed voice send is retried instead of dropped, and the note for a reply too long for voice goes only to the voice session.

Media sent mid-stream are judged by what the stream handle reports it sent, so a photo Telegram failed to send mid-stream goes out with the final delivery.

A session whose stream finished cleanly but failed to send a generated image or document now gets that media in a follow-up message, without the text again. A reply that would reach a chat empty (no attachment, and no text once the channel renders it) fails its delivery attempt and is retried instead of being recorded as delivered.

Once a private profile exists, two ways out of it that no tool set shows are closed, in every profile (design/agents.md → Private Profiles):

- **Stored attachments.** The file tools and a skill's `ctx.files` no longer reach the images, documents, uploads and voice clips kept in the same bucket as the file workspace. Files saved in the workspace under `generated/`, `inbound/`, `normalized/` or `direct-voice/` are hidden with them, so move those first; `cogmo profile private` says so.
- **Telegram link previews.** The bot sends and edits its messages without them, since Telegram fetches a previewed URL as soon as a message holds it.

Nothing changes until a profile is marked private. If the mark can't be read, both are closed.

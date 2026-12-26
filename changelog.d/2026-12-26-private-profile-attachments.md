Once a private profile exists, two more ways out of it are closed, in every profile (design/agents.md → Private Profiles):

- **Stored attachments.** `read_file`, `list_files` and a skill's `ctx.files` no longer see the images, documents, uploads and voice clips kept in the same bucket as the file workspace.
- **Telegram link previews.** The bot sends and edits its messages without them, since Telegram fetches a previewed URL as soon as a message holds it.

Nothing changes until a profile is marked private. If the mark can't be read, both are closed.

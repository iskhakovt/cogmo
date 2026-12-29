A scheduled message goes where the user is. Its admission looks at the chats that can reach the user, takes the one active last, and posts on the conversation that chat is on. With every chat idle, it opens a fresh conversation and moves them all there.

- A chat that resumed an older conversation gets the message in that conversation, and stays on it.
- The message is never posted on a conversation only a Web UI tab still shows while another chat reaches the user.
- For a user with nothing but the Web UI, only open tabs count. With every tab closed, the message goes to the newest conversation, the one the Web UI opens, or to a fresh one when that is idle.
- With two chats on different conversations, the message goes to the one active last and neither moves.
- A scheduled message, or a pipeline's stage, never reaches a Telegram group. The bot answers only in private chats, but a group session from before that rule could still be on record.
- Resuming a conversation counts as activity, as it does for the idle check on an incoming message.

The rule is in `design/scheduling.md` → Synthetic conversation turn.

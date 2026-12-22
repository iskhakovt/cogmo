**A conversation resumed after the idle window takes its first message.** The idle check behind `resolveSession` measures quiet from the later of the session's opening (`channel_sessions.created_at`) and the conversation's last message. Telegram's `/resume`, its `/sessions` buttons (outside an open boundary prompt) and the prompt's Resume keep the chat on the chosen conversation, for messages and for commands that act on the current one (`/name`, `/voice`, `/repair`).

A web chat's session (`receive: "all"`) is exempt from idle rotation, so a tab left open past the window still sends.

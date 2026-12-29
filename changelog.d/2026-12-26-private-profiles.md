A profile can be marked private, for conversations that read data other profiles shouldn't keep: `cogmo profile private <profile> --yes`. Without `--yes` the command says what would change. The mark is permanent, and the profile new chats start with can't have it (design/agents.md → Private Profiles).

- **Nothing kept is shared.** The Observer doesn't read a private profile's conversations, earlier turns included, so no memory or rule comes from them; `/reflect` says so. Facts it staged before the mark stay out of the shared bank. Writes to memory, core memory and the file workspace are refused, a skill's too, and reading them still works. So is a coding task on the `skills` repo, which would publish a skill to every profile.
- **Conversations stay with it.** `/profile switch` away from one is refused; `/new <profile>` starts one elsewhere. `list_tasks` and `remove_task` in another profile don't see its scheduled tasks; `/schedules` shows them all.
- **Tools by name only.** `*` and other patterns offer nothing in a private profile, except one that spells out a server, such as `mcp__mail__*`. `define_pipeline`, `activate_pipeline` and `register_skill` aren't offered. The system prompt tells the model what it can't save. `cogmo profile private` and `cogmo profile tools` list the named tools that may send what the profile reads somewhere else.

Not covered: other profiles' file tools can read the images, documents and voice clips such a conversation stored, Telegram fetches a link in a reply to show its preview, and a profile whose tool set holds `*` is still offered every tool server.

Migration `0139` adds `profiles.private`, false for every existing profile, which changes nothing for them. An older release ignores the mark.

The web UI's System page shows each scheduled task's id, and `/schedules` points there for the tasks past the 15 it shows.

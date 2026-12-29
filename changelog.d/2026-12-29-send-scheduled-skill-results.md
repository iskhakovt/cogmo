**What a scheduled skill returns is now sent to you.** Skills that already run on a schedule start to send with this release. Each successful scheduled run's result arrives as a message in the chat you used last, by the rule reminders follow, and your next message can refer to it. No model turn is spent on it. The text is shown as plain text, with the skill's secrets masked.

A run that returns nothing sends nothing: `null`, an empty string, or an output whose fields are all empty. A skill that runs often should return something only when there is news; one that always returns text sends a message on every run, so change it or disable it with `/skills` if you don't want them. With no reachable chat, the result stays in the run's record and isn't sent later. A run sends at most one message, so one whose delivery was cut off by a crash isn't repeated.

The agent plans a skill with its own schedule again when you want its result on a clock.

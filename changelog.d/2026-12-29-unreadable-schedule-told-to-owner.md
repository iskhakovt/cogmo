A schedule that can't be read now affects only itself, and its owner is told. One unreadable skill schedule used to stop every due skill from starting, minute after minute; the others now start, and the skill itself starts again as soon as its schedule can be read. A stored task whose schedule can't be read was switched off with only a log line. In both cases the agent now sends the owner one message that says which schedule it is, what is wrong with it and how to write it instead.

A skill whose schedule has no further date, such as one limited to a single year, runs its last time and then stays quiet, where it used to stop the other skills too.

The server now refuses to start when `USER_TIMEZONE` is not a time zone. It started before, and then failed on every chat turn.

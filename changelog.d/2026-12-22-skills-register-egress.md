**Registering a skill goes through the skills egress proxy.** With `COGMO_SKILLS_EGRESS_DIR` set, no session a register starts has a network: the lockfile compile, the install, the checks, the schema import and the tests each have the proxy as their one way out. A coding task's check of a skill and an approve work the same way.

- **Installing** (the compile and the install) reaches the package index and nothing else.
- **The skill's own code** (its import and its tests) reaches nothing: a request to a host the skill declares gets a recorded placeholder answer, and any other is refused. By then the install's credential no longer works.
- **When the proxy is down,** or has no certificate yet, the register pauses with `registrar_unavailable: index` instead of refusing the skill, and an approve leaves the deploy pending.

Each register keeps its phase in the new `skill_register_sessions` table, and its requests are recorded in `skill_egress` under it. With the proxy on, this needs the skills image of the same release. With the setting unset, nothing changes.

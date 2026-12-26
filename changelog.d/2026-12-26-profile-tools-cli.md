`cogmo profile list` shows every profile with its tool set, and `cogmo profile tools <profile> <tool>...` replaces one, org profiles included (deploy.md → Profiles). Without tools it shows the current set, and `--none` empties it. A profile is given by its name, or by its id when an org profile and the user's own share the name.

A tool is allowed when any one entry of the set matches it, so an exclusion beside another entry takes nothing away. The command says so when it stores such a set.

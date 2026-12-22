No skill code can write a dependency environment any more. Container-tier workers, and the sessions in which `register_skill` imports, checks and tests a skill, mount the shared venv volume read-only. A missing environment is installed in a short sandbox session of its own, which runs the install and nothing else and is gone before the task is sent. This holds with and without the egress proxy.

`COGMO_SKILLS_DEPS_VOLUME` now defaults to `cogmo-skills-venvs`, which Cogmo creates with the label `cogmo.skills_venvs=read-only`. Each skill's dependencies install again at its first run. The old volume, `cogmo-skills-deps-cache`, stays on the host, unused, until you remove it. A configured volume that exists without the label is used, with a warning at boot.

The first run after a dependency change takes about 0.6 s longer, for the extra session. Dependencies are compiled to bytecode at install, since a task can no longer cache it.

The sessions in which `register_skill` runs skill code have the read-only root filesystem and the unprivileged task user that workers have, so a test that writes outside `/tmp`, `$HOME` and `/var/tmp` fails with `EROFS`.

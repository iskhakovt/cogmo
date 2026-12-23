"""The runtime's ABI tag: `py<major>.<minor>` on x86_64, and with the machine
appended elsewhere, as in `py<major>.<minor>-aarch64`.

A skill venv on `/skill-venvs` is named `<lockfile hash>-<tag>`. The host's
populate and reap scripts (`apps/server/src/skills/deps.ts`,
`deps-reaper.ts`) read the tag from `-I -m cogmo_skills_runtime.abi`, run by
the runtime interpreter, and the supervisor builds the same name to activate a
venv. A lockfile's hash is the same on every architecture, and its wheels are
not, so an image on another Python minor or architecture has a different tag:
it populates fresh venvs and the reaper sweeps the old ones.
"""

import os
import sys


def python_abi_tag() -> str:
    python = f"py{sys.version_info.major}.{sys.version_info.minor}"
    machine = os.uname().machine
    return python if machine == "x86_64" else f"{python}-{machine}"


if __name__ == "__main__":
    print(python_abi_tag())

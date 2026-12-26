Skills, the devbase image and the toolchain in the skills repo run uv 0.14.0, ruff 0.17.8 and PyYAML 6.0.5, which bounds the parsing of base-60 integers (CVE-2026-142207). uv 0.14 refuses a wheel that holds the same path twice and stops a download at the size its index states, so a skill dependency with either fault now fails to install.

Registering a skill whose lockfile pins a wheel uv 0.14 calls invalid (two entries for one path, a script name PyPI wouldn't accept, a `.data` entry that isn't a directory) fails with the reason, instead of asking for a retry that would fail the same way.

The devbase image, which coding tasks run in, is built on Ubuntu 26.04. It pins the base by its full version (`3.0.14-ubuntu26.04`), so Dependabot offers newer ones.

- The system Python is 3.14, which satisfies the skills repo's `requires-python`, so a plain `uv run` there uses it instead of downloading one. Cogmo's own install and verify commands use a managed Python of the skills image's exact version, so their lockfiles match register's.
- A repo whose `requires-python` admits 3.14 and that has no `.python-version` gets 3.14 too. Pinned dependencies without a wheel for 3.14 then build from source, which may fail. A `.python-version` of `3.12`, or an upper bound of `<3.13`, has uv download Python 3.12 instead. In a task open across the upgrade, a `.venv` built on the old system Python works again once `uv run` or `uv sync` rebuilds it.
- Most core utilities are uutils' Rust ones; `cp`, `mv` and `rm` stay GNU, and `sudo` is the original. GCC is 15, OpenSSL 3.5, OpenSSH 10.2 and git 2.56.
- `LANG` is `C.UTF-8`.
- `pebble`, a service manager Ubuntu's base image carries outside any package, is removed: no upgrade could patch it.

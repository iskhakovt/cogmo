The devbase image, which coding tasks run in, is built on Ubuntu 26.04. It pins the base by its full version (`3.0.14-ubuntu26.04`), so Dependabot offers each new one.

- The system Python is 3.14, which satisfies the skills repo's `requires-python`, so a plain `uv run` there uses it instead of downloading one. Cogmo's own install and verify commands still run the managed Python of the exact version the skills image has, and the lockfile they write is byte-identical to register's.
- Most core utilities are uutils' Rust ones; `cp`, `mv` and `rm` stay GNU, and `sudo` is the original. GCC is 15, OpenSSL 3.5, OpenSSH 10.2 and git 2.56.
- `LANG` is `C.UTF-8`.
- `pebble`, a service manager Ubuntu's base image carries outside any package, is removed: no upgrade could patch it.

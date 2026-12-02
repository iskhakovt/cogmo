The skills toolchain moves to uv 0.13.10, pyrefly 1.5.0 and ruff 0.17.6, in the images, CI and the runtime image's dev group.

The toolchain sets pyrefly's `min-severity = "error"`, so register's findings stay errors: pyrefly 1.5.0 lists warnings beside them once one error fails the check. `ctx.files.list` annotates its return as `builtins.list`, since its own name shadows the builtin in the class scope where the annotation evaluates.

pyrefly 1.5.0 resolves annotation names in the class body first and catches more reads of possibly uninitialized names, and ruff 0.17.6's F823 catches more reads before assignment of a local bound more than once, so a skill can gain a finding on its next tip.

`cogmo-skills` and `cogmo-devbase` are published for `linux/arm64` as well as `linux/amd64`, as `cogmo` is, so container-tier skills and coding tasks run natively on an ARM host.

The container suites run on both architectures on every PR that changes code, and again in a release against the exact images about to be tagged. A release tags all three images for both platforms only once those pass.

A skill's dependency environment on `COGMO_SKILLS_DEPS_VOLUME` belongs to one architecture. A deployment that moves between amd64 and arm64 keeps its skills and their lockfiles, and each skill installs its dependencies again at its first run.

`ResourceLimitsSchema` requires `cpus` of at least one nano-CPU (1e-9). A smaller limit rounded to `NanoCpus: 0`, which Docker reads as unlimited; the Docker API proxy now refuses to register a task with such a limit, and every limit it accepts gives the proxy and the supervisor a `NanoCpus` of at least 1.

The Docker API proxy's zero check on a body field outside the allowlist walks the value with its own stack, so an object nested 100,000 deep is `denied` (or dropped, when every leaf is zero) instead of overflowing the call stack and answering 500.

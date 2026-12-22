Consecutive tasks on a container-tier skill worker no longer share anything writable except the dependency cache. A worker's root filesystem is read-only, with size-limited tmpfs mounts at `/tmp` (a quarter of the session's memory), `$HOME`, `/var/tmp` and `/dev/shm` (an eighth each). Between tasks its supervisor empties them, removes every SysV IPC object and POSIX message queue, and ends the worker if anything is left or the wipe takes more than two seconds.

Skill code runs under uid 1000 with no capability, below a supervisor that runs as the container's root, so a task can no longer signal the supervisor or the egress bridge.

A skill that kept files on a warm worker between runs no longer finds them, one that writes elsewhere gets `EROFS`, and one that overfills a mount gets `ENOSPC`. The supervisor protocol is version 10, so a skills image older than this release is refused at the worker's handshake.

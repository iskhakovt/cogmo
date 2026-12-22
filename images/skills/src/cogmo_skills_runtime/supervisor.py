"""Long-lived task-dispatch supervisor.

Architecture (see design/skills.md "Warm pool"):

  - The TS worker (`src/skills/worker-container/worker.ts`) spawns this
    module via `python3 -I -u -m cogmo_skills_runtime` once at create
    time. It announces `supervisor_ready` with its protocol version and
    stays alive across the worker's lifetime.
  - Two processes per task, both forked from the supervisor's clean
    `sys.modules` snapshot:

      supervisor (subreaper, non-dumpable; owns the host channel, never reads it)
        └─ relay    (one per task; reads the host channel, relays one task)
             └─ task (runs the skill; stdin/stdout are private pipes to the relay)

    The relay forks the task process *before* it reads anything from the
    host, so no task's process ever inherits host data read on another
    task's behalf. The supervisor never reads host input at all.
  - The relay forwards the task's `ctx_call`s stamped with the task id,
    delivers only `ctx_result`s carrying that id, forwards the task's one
    `task_result`, and stops. It enforces the wall clock. A `ctx_result`
    with no task id comes from a host that predates task binding and
    fails the task with `host_protocol_mismatch`.
  - Once the relay exits, the supervisor SIGKILLs every process still
    in its subtree — the task, anything the task forked, detached or
    re-sessioned — and reaps them. Orphans reparent to the supervisor
    (`PR_SET_CHILD_SUBREAPER`), so the subtree is complete. Only when it
    is empty does the supervisor send `task_exited`, which is what
    releases the worker host-side. A subtree it cannot empty makes the
    supervisor exit, which the host treats as a dead worker.
  - The supervisor, relay and bridge run as container root; the task
    process drops to `TASK_UID` before it reads its task, so a task can
    signal, trace or open the files of no process but its own. The relay
    takes no task until the drop is confirmed. The session grants the
    supervisor SETUID, SETGID and KILL, and nothing else.
  - After the sweep the supervisor empties every directory the task uid
    can write (`WIPED_DIRS`) and removes every IPC object. A wipe that
    fails or leaves an entry makes it exit, as a failed sweep does. It
    refuses to start in a session laid out otherwise (`_isolation_gap`).
  - The supervisor and relay are also non-dumpable (`PR_SET_DUMPABLE` 0).
    Task processes start a new session (so `kill(0, …)` stays inside the
    task) with `PR_SET_NO_NEW_PRIVS`.
    A task process's stderr is the supervisor's pipe, opened anew: a
    write-only log pipe the host never parses for frames.
  - Where the session's egress socket is mounted, the supervisor forks the
    egress bridge (`bridge.py`) before the first relay, and the sweep spares
    it. After each wipe the bridge drops the task's connections and
    confirms. One that has exited, or doesn't confirm, makes the supervisor
    exit instead of sending `task_exited`.

Why hand-rolled (vs `multiprocessing` / `pebble`):
`multiprocessing.process.BaseProcess._bootstrap()` unconditionally
calls `util._close_stdin()` in every worker child, and neither library
kills a task's descendants or gives the relay a channel the task cannot
write to. PEP 734 subinterpreters considered too; ecosystem isn't ready
(numpy/pandas don't support `Py_mod_multiple_interpreters`, async bridge
is hand-rolled, no production adopters). Revisit at 3.16+.
"""

import asyncio
import ctypes
import errno
import fcntl
import gc
import json
import os
import re
import select
import selectors
import signal
import socket
import stat
import sys
import time
import traceback
from collections.abc import Callable, Mapping
from typing import Any, NamedTuple

from cogmo_ctx import RunInfo
from cogmo_skills_runtime import bridge as egress_bridge
from cogmo_skills_runtime.abi import python_abi_tag
from cogmo_skills_runtime.prctl import (
    PR_SET_CHILD_SUBREAPER,
    PR_SET_DUMPABLE,
    PR_SET_NO_NEW_PRIVS,
    prctl,
)
from cogmo_skills_runtime.runner import _main as _run_main

# Wire protocol version announced in `supervisor_ready`. The host refuses
# a supervisor announcing any other version (`SUPERVISOR_PROTOCOL_VERSION`
# in `src/skills/protocol.ts`), so it also marks what else the host runs
# in this image.
PROTOCOL_VERSION = 10

DEFAULT_WALL_CLOCK_S = 60
# Ceiling on a task's wall clock: far above any budget a manifest declares,
# and with `RELAY_GRACE_S` on top still inside the longest wait epoll takes,
# a C int of milliseconds (about 24.9 days).
MAX_WALL_CLOCK_S = 7 * 24 * 3600
SIGKILL_GRACE_S = 2.0
# Supervisor backstop past the relay's own wall clock, for a relay that
# stopped responding (e.g. SIGSTOPped by the task it serves).
RELAY_GRACE_S = 2.0
# How long the supervisor keeps killing a task's subtree before giving up
# on the worker.
SWEEP_DEADLINE_S = 2.0
# How long the egress bridge has to listen once forked, inside the host's
# 30 s handshake, and to drop a task's connections after its sweep.
BRIDGE_START_DEADLINE_S = 10.0
BRIDGE_RESET_DEADLINE_S = 2.0
# How long emptying what a task could write may take before the supervisor
# gives up on the worker.
WIPE_DEADLINE_S = 2.0

# The image's `cogmo` user, which nothing but a task process runs as while a
# task runs. `SKILLS_TASK_UID` in
# `apps/server/src/skills/worker-container/task-isolation.ts`.
TASK_UID = 1000
TASK_HOME = "/home/cogmo"
# Everywhere the task uid can write. The session mounts each one, owned by
# container root with the sticky bit, so a task owns none of them: it can't
# leave a mode, a timestamp or an attribute on the directory itself.
WIPED_DIRS = ("/tmp", TASK_HOME, "/var/tmp", "/dev/shm", "/dev/mqueue")

# Matches the runner's frame cap: a `ctx.http` body travels in both
# directions, up to the host's 5 MiB cap plus JSON escaping.
MAX_FRAME_BYTES = 16 * 1024 * 1024
_READ_CHUNK = 1 << 16

_HOST_IN = 0
_HOST_OUT = 1

# Relay exit codes, read by the supervisor.
_RELAY_DONE = 0
_RELAY_HOST_CLOSED = 3
_RELAY_NO_TASK_PROCESS = 4


class FrameTooLargeError(Exception):
    """A peer sent more than `MAX_FRAME_BYTES` without a newline."""


class _LineReader:
    """Splits NDJSON frames off a raw fd, holding a partial frame between reads."""

    def __init__(self, fd: int) -> None:
        self.fd = fd
        self.eof = False
        # Set when the last read on a non-blocking fd found the pipe empty.
        self.drained = False
        self._buf = bytearray()

    def read(self) -> list[bytes]:
        """One `read(2)`; returns the frames it completed. Sets `eof` when the writer closed."""
        try:
            chunk = os.read(self.fd, _READ_CHUNK)
        except BlockingIOError:
            self.drained = True
            return []
        self.drained = False
        if not chunk:
            self.eof = True
            return []
        # The held partial frame has no newline, so only the new chunk is
        # searched — a multi-MB frame costs one pass, not one per chunk.
        self._buf += chunk
        frames: list[bytes] = []
        nl = self._buf.find(b"\n", len(self._buf) - len(chunk))
        while nl >= 0:
            frames.append(bytes(self._buf[:nl]))
            del self._buf[: nl + 1]
            nl = self._buf.find(b"\n")
        if len(self._buf) > MAX_FRAME_BYTES:
            raise FrameTooLargeError()
        return frames


def _parse(frame: bytes) -> dict[str, Any] | None:
    try:
        msg = json.loads(frame)
    except ValueError:
        return None
    return msg if isinstance(msg, dict) else None


def _write_all(fd: int, data: bytes) -> None:
    view = memoryview(data)
    while view:
        view = view[os.write(fd, view) :]


def _send(obj: Mapping[str, object]) -> None:
    """Write one frame to the host. Only the supervisor and the relay hold the host fds."""
    _write_all(_HOST_OUT, (json.dumps(obj) + "\n").encode())


def _failure(task_id: str, error_kind: str, error: str) -> dict[str, object]:
    """A failed `task_result`; `error_kind` is a run error kind the host accepts."""
    return {"type": "task_result", "id": task_id, "ok": False, "errorKind": error_kind, "error": error}


def _wait_with_timeout(pid: int, timeout_s: float) -> int:
    """Block until `pid` exits or `timeout_s` elapses.

    Returns the wait status on normal exit; raises `TimeoutError` if the
    timeout fires first (caller is expected to SIGKILL the child).
    """
    pidfd = os.pidfd_open(pid)
    try:
        # Closed explicitly: a selector and its key map form a reference
        # cycle, so dropping it leaves the epoll fd to a later GC pass.
        with selectors.DefaultSelector() as sel:
            sel.register(pidfd, selectors.EVENT_READ)
            events = sel.select(timeout=timeout_s)
        if not events:
            raise TimeoutError()
        # Child is exit-ready; reap it.
        _, status = os.waitpid(pid, 0)
        return status
    finally:
        try:
            os.close(pidfd)
        except OSError:
            pass


def _kill_and_reap(pid: int) -> None:
    """SIGKILL the child and wait up to `SIGKILL_GRACE_S` for it. A process
    stuck in the kernel can outlast that, and is left: a caller that needs it
    gone fails on its own check, the sweep after a task or the wipe's verdict.
    """
    try:
        os.kill(pid, signal.SIGKILL)
    except ProcessLookupError:
        return  # already gone
    deadline = time.monotonic() + SIGKILL_GRACE_S
    while time.monotonic() < deadline:
        try:
            done_pid, _ = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            return
        if done_pid != 0:
            return
        time.sleep(0.01)


def _exit_detail(status: int) -> str:
    if os.WIFSIGNALED(status):
        return f"signal={os.WTERMSIG(status)}"
    return f"exit={os.WEXITSTATUS(status)}"


def _descendants(root: int) -> list[int]:
    """Every live or zombie process below `root`, from a `/proc` scan."""
    children: dict[int, list[int]] = {}
    for name in os.listdir("/proc"):
        if not name.isdigit():
            continue
        try:
            with open(f"/proc/{name}/stat", "rb") as f:
                stat = f.read()
        except OSError:
            continue  # exited mid-scan
        # `comm` may hold spaces and parens; ppid is the second field after the last ')'.
        ppid = int(stat[stat.rindex(b")") + 2 :].split()[1])
        children.setdefault(ppid, []).append(int(name))
    found: list[int] = []
    stack = [root]
    while stack:
        for child in children.get(stack.pop(), ()):
            found.append(child)
            stack.append(child)
    return found


def _reap_children() -> None:
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        if pid == 0:
            return


class _Bridge(NamedTuple):
    """The egress bridge's process, by raw fds: an object owning one would
    close the task's reused fd if it were finalized there."""

    pid: int
    pidfd: int
    # The supervisor's end of the socketpair `bridge.run_forked` serves.
    control: int


def _readable(fd: int, timeout_s: float) -> bool:
    return bool(select.select([fd], [], [], timeout_s)[0])


def _bridge_ready(bridge: _Bridge, deadline_s: float) -> bool:
    """Wait until the bridge listens with no connection open. False if it exited or is too slow."""
    try:
        return _readable(bridge.control, deadline_s) and os.read(bridge.control, 1) == egress_bridge.READY
    except OSError:
        return False


def _reset_bridge(bridge: _Bridge) -> bool:
    """Have the bridge drop every connection. False if it exited or doesn't answer."""
    try:
        os.write(bridge.control, b"\x01")
    except OSError:
        return False
    return _bridge_ready(bridge, BRIDGE_RESET_DEADLINE_S)


def _start_bridge() -> _Bridge | None:
    """Fork the egress bridge and wait until it listens. None in a session with no egress socket."""
    if not os.path.exists(egress_bridge.EGRESS_SOCKET):
        return None
    ours, theirs = socket.socketpair()
    pid = os.fork()
    if pid == 0:
        code = 1
        try:
            egress_bridge.run_forked(theirs.fileno())
            code = 0
        except BaseException:
            traceback.print_exc()
        finally:
            os._exit(code)
    theirs.close()
    bridge = _Bridge(pid, os.pidfd_open(pid), ours.detach())
    if not _bridge_ready(bridge, BRIDGE_START_DEADLINE_S):
        sys.stderr.write("supervisor: the egress bridge did not start\n")
        _kill_bridge(bridge)
        raise SystemExit(1)
    return bridge


def _kill_bridge(bridge: _Bridge) -> None:
    try:
        # By pidfd: once the bridge is reaped, its pid may be another process's.
        signal.pidfd_send_signal(bridge.pidfd, signal.SIGKILL)
    except ProcessLookupError:
        pass


def _sweep_descendants(deadline_s: float, bridge: _Bridge | None) -> bool:
    """SIGKILL and reap every process below the supervisor but its egress
    bridge. True once none remain.

    Loops because a process can fork between a scan and its kill; every
    round kills everything that existed at its scan, so a forking tree
    runs out of survivors within a few rounds.
    """
    me = os.getpid()
    deadline = time.monotonic() + deadline_s
    while True:
        _reap_children()
        # Spared only while its pidfd says it lives. Reaping happens above
        # alone, so within a round the pid can't pass to a task's process.
        spared = bridge.pid if bridge is not None and not _readable(bridge.pidfd, 0) else None
        pids = [pid for pid in _descendants(me) if pid != spared]
        if not pids:
            return True
        if time.monotonic() >= deadline:
            sys.stderr.write(f"supervisor: {len(pids)} task process(es) survived the sweep: {pids}\n")
            return False
        for pid in pids:
            try:
                os.kill(pid, signal.SIGKILL)
            except ProcessLookupError, PermissionError:
                pass
        time.sleep(0.001)


def _become_task_user() -> None:
    """Drop the calling process to the task uid for good. Raises unless it holds nothing more."""
    os.setgroups([])
    os.setresgid(TASK_UID, TASK_UID, TASK_UID)
    os.setresuid(TASK_UID, TASK_UID, TASK_UID)
    with open("/proc/self/status") as f:
        status = dict(line.rstrip("\n").split(":\t", 1) for line in f if ":\t" in line)
    kept = [name for name in ("CapInh", "CapPrm", "CapEff", "CapAmb") if int(status[name], 16) != 0]
    if kept or os.getgroups() or os.getresuid() != (TASK_UID,) * 3 or os.getresgid() != (TASK_UID,) * 3:
        raise RuntimeError(f"the drop to uid {TASK_UID} left privileges behind: {kept}")
    os.environ["HOME"] = TASK_HOME


def _run_as_task_user(body: Callable[[], None], deadline_s: float) -> bool:
    """Run `body` in a process under the task uid. False if it fails or outlasts the deadline."""
    pid = os.fork()
    if pid == 0:
        code = 1
        try:
            _become_task_user()
            body()
            code = 0
        except BaseException:
            traceback.print_exc()
        finally:
            os._exit(code)
    try:
        return _wait_with_timeout(pid, deadline_s) == 0
    except TimeoutError:
        _kill_and_reap(pid)
        return False


# The IPC_RMID calls, by the name of the kind's table under /proc/sysvipc.
_IPC_RMID = 0
_IPC_REMOVERS: Mapping[str, Callable[[ctypes.CDLL, int], int]] = {
    "shm": lambda libc, ipc_id: libc.shmctl(ipc_id, _IPC_RMID, None),
    "sem": lambda libc, ipc_id: libc.semctl(ipc_id, 0, _IPC_RMID),
    "msg": lambda libc, ipc_id: libc.msgctl(ipc_id, _IPC_RMID, None),
}


def _ipc_objects() -> list[tuple[str, int]]:
    """Every SysV object in the session's IPC namespace, whoever owns it: its kind and its id."""
    found: list[tuple[str, int]] = []
    for kind in _IPC_REMOVERS:
        with open(f"/proc/sysvipc/{kind}") as f:
            found.extend((kind, int(line.split()[1])) for line in f.readlines()[1:])
    return found


def _empty_dir(directory: int) -> None:
    """Remove everything below the open `directory`, following no link."""
    for name in os.listdir(directory):
        if stat.S_ISDIR(os.stat(name, dir_fd=directory, follow_symlinks=False).st_mode):
            # Any mode the task left is its own to change back. The entry can't
            # turn into a link in between: no task process is left.
            os.chmod(name, 0o700, dir_fd=directory)
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            try:
                _empty_dir(child)
            finally:
                os.close(child)
            os.rmdir(name, dir_fd=directory)
        else:
            os.unlink(name, dir_fd=directory)


def _empty_writable() -> None:
    for path in WIPED_DIRS:
        directory = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            _empty_dir(directory)
        finally:
            os.close(directory)
    libc = ctypes.CDLL(None, use_errno=True)
    for kind, ipc_id in _ipc_objects():
        if _IPC_REMOVERS[kind](libc, ipc_id) != 0:
            raise OSError(ctypes.get_errno(), f"IPC_RMID of a {kind} object")


def _leftovers() -> int:
    """How many entries the writable directories and the IPC namespace hold."""
    return sum(len(os.listdir(path)) for path in WIPED_DIRS) + len(_ipc_objects())


def _wipe() -> bool:
    """Empty what the last task could write, once its processes are gone.
    False if it fails or leaves anything behind.

    The removal runs as the task uid, which owns all a task can create and,
    as an IPC object's creator, may remove one it gave away. So the supervisor
    needs no capability over another uid's files or IPC objects.
    """
    if _leftovers() == 0:
        return True
    if not _run_as_task_user(_empty_writable, WIPE_DEADLINE_S):
        sys.stderr.write("supervisor: the wipe failed\n")
        return False
    if left := _leftovers():
        sys.stderr.write(f"supervisor: the wipe left {left} entries behind\n")
        return False
    return True


def _isolation_gap() -> str | None:
    """Why this session can't keep tasks apart, or None. Never serves a task otherwise:
    on a machine of its own, the wipe would empty that machine's directories. It can't
    tell a mount or an IPC namespace shared with another container; Cogmo shares none."""
    if os.geteuid() != 0:
        return "it does not run as container root"
    if not os.statvfs("/").f_flag & os.ST_RDONLY:
        return "its root filesystem is writable"
    for path in WIPED_DIRS:
        if not os.path.ismount(path):
            return f"{path} is not a mount of its own"
        status = os.stat(path)
        if status.st_uid != 0 or stat.S_IMODE(status.st_mode) != 0o1777:
            return f"{path} is not container root's with mode 1777"
    if not _run_as_task_user(lambda: None, WIPE_DEADLINE_S):
        return f"it cannot run a process as uid {TASK_UID}"
    return None


# In-container root for the deps-cache volume mount. Mirrors
# `DEPS_CACHE_VOLUME_TARGET` on the TS side (`src/sandbox/index.ts`);
# the populator and supervisor must agree on this path. Module-level
# so tests can `monkeypatch.setattr(supervisor, "SKILL_VENVS_ROOT", ...)`
# to redirect venv resolution into a fixture dir.
SKILL_VENVS_ROOT = "/skill-venvs"

# Defense-in-depth: refuse non-sha256-hex values so a malformed
# lockfile_hash on the wire (e.g. `..` or an absolute path) can't
# escape `SKILL_VENVS_ROOT` via `os.path.join`. The TS-side protocol
# schema already validates the shape host-side; this is the supervisor's
# independent guard.
_LOCKFILE_HASH_RE = re.compile(r"^[0-9a-f]{64}$")


def _skill_venv_path(lockfile_hash: str) -> str:
    """Compute the venv path for a given lockfile hash on this image.

    The path includes the runtime's Python ABI so an image bump that
    changes Python minor (or major) routes to a fresh venv. The
    populate script reads the same tag from `-I -m cogmo_skills_runtime.abi`,
    run by the runtime interpreter; same image -> same Python -> same path.

    Raises RuntimeError if `lockfile_hash` isn't a sha256-hex string;
    `os.path.join` doesn't normalise `..` and would otherwise compose
    a path outside `SKILL_VENVS_ROOT` for hostile input.
    """
    if not _LOCKFILE_HASH_RE.match(lockfile_hash):
        raise RuntimeError(f"skill_venv: lockfile_hash must be sha256 hex (got {lockfile_hash!r})")
    return os.path.join(SKILL_VENVS_ROOT, f"{lockfile_hash}-{python_abi_tag()}")


def _activate_skill_venv(lockfile_hash: str) -> None:
    """Activate the skill venv for `lockfile_hash` in the current process.

    Must run in the task process *before* any skill code imports. We
    prepend the venv's `site-packages` to `sys.path`, set
    `VIRTUAL_ENV`, and prepend `<venv>/bin` to PATH. The supervisor's
    own runtime venv (where `cogmo_skills_runtime` lives) stays on
    `sys.path` after the prepended entry — `import cogmo_skills_runtime`
    keeps resolving for the runner, while `import httpx` (or any other
    skill-declared dep) now resolves against the skill venv.

    Raises `RuntimeError` if the venv layout doesn't look right; the
    runner's try/except catches it and surfaces a task_result so the
    host doesn't hang.
    """
    venv_path = _skill_venv_path(lockfile_hash)
    site_packages = os.path.join(
        venv_path,
        "lib",
        f"python{sys.version_info.major}.{sys.version_info.minor}",
        "site-packages",
    )
    if not os.path.isdir(site_packages):
        raise RuntimeError(f"skill_venv has no site-packages at {site_packages}")
    sys.path.insert(0, site_packages)
    os.environ["VIRTUAL_ENV"] = venv_path
    bin_dir = os.path.join(venv_path, "bin")
    existing_path = os.environ.get("PATH", "")
    os.environ["PATH"] = f"{bin_dir}:{existing_path}" if existing_path else bin_dir


def _run_one_task_in_child(task: Mapping[str, object]) -> None:
    """Runs in the task process. Returns nothing; the runner writes its
    own task_result to stdout (the private pipe to the relay).
    """
    body = str(task.get("body", ""))
    inputs = task.get("inputs")
    task_id = str(task["id"])
    run = _run_info(task.get("run"))
    if run is None:
        _write_task_failure(task_id, "runtime_unavailable", "task_invoke carries no run id and key")
        return
    env = task.get("env")
    if isinstance(env, dict):
        # The run's egress credential is in it: set here alone, so neither the
        # supervisor nor another task has it.
        os.environ.update(env)
    lockfile_hash = task.get("lockfileHash")
    if isinstance(lockfile_hash, str) and lockfile_hash:
        try:
            _activate_skill_venv(lockfile_hash)
        except Exception as e:
            _write_task_failure(task_id, "dependency_unavailable", f"skill_venv: {e}")
            return
    try:
        asyncio.run(_run_main(body, inputs, task_id, run))
    except BaseException as e:
        # The runner's own try/except covers normal Python exceptions;
        # this catches BaseException (KeyboardInterrupt, SystemExit) and
        # surfaces a synthetic task_result so the host doesn't hang.
        _write_task_failure(task_id, "skill_raised", f"supervisor_child_aborted: {type(e).__name__}: {e}")


def _run_info(value: object) -> RunInfo | None:
    """The task's `run`, `{ id, key }`, which `ctx.run()` returns; None when malformed."""
    if not isinstance(value, dict):
        return None
    run_id, key = value.get("id"), value.get("key")
    if not isinstance(run_id, str) or not isinstance(key, str) or not run_id or not key:
        return None
    return {"id": run_id, "key": key}


def _write_task_failure(task_id: str, error_kind: str, error: str) -> None:
    """Write a failed `task_result` to the task's stdout, the private pipe to the relay."""
    try:
        sys.stdout.write(json.dumps(_failure(task_id, error_kind, error)) + "\n")
        sys.stdout.flush()
    except Exception:
        pass


def _open_own_stderr() -> None:
    """Reopen the stderr pipe. An inherited fd shares its flags and its `flock`
    with the supervisor's, so what a task set there would reach every later task."""
    if stat.S_ISFIFO(os.fstat(2).st_mode):
        own = os.open("/proc/self/fd/2", os.O_WRONLY)
        os.dup2(own, 2)
        os.close(own)


def _stderr_pipe_size() -> int | None:
    """What the stderr pipe holds, or None where stderr is no pipe."""
    return fcntl.fcntl(2, fcntl.F_GETPIPE_SZ) if stat.S_ISFIFO(os.fstat(2).st_mode) else None


def _restore_stderr_pipe(size: int | None) -> bool:
    """Undo a task's change to the size of the stderr pipe, which is the pipe's
    own and so shared by every fd open on it. False if the kernel refuses."""
    if size is None or _stderr_pipe_size() == size:
        return True
    try:
        fcntl.fcntl(2, fcntl.F_SETPIPE_SZ, size)
    except OSError as e:
        sys.stderr.write(f"supervisor: cannot restore the stderr pipe: {e}\n")
        return False
    return True


def _task_process(to_task_r: int, from_task_w: int, dropped_w: int) -> None:
    """Body of the task process: private stdio and the task uid, then one task."""
    os.setsid()
    prctl(PR_SET_NO_NEW_PRIVS, 1)
    os.dup2(to_task_r, 0)
    os.dup2(from_task_w, 1)
    # A pipe opened by path (`/dev/stderr`) is checked against its inode, which
    # belongs to the uid that made it. Write alone, as the inherited fds allow.
    for fd in (1, 2):
        if stat.S_ISFIFO(os.fstat(fd).st_mode):
            os.fchmod(fd, 0o622)
    _open_own_stderr()
    _become_task_user()
    os.write(dropped_w, b"\x01")
    # Drop every other inherited fd: the relay's pipe ends and the
    # supervisor's status pipe. The host channel is gone once 0/1 are
    # replaced. CPython closes the range with close_range(2), so a large
    # RLIMIT_NOFILE costs nothing (0.03 ms at 524288 in the runtime image).
    os.closerange(3, os.sysconf("SC_OPEN_MAX"))
    reader = _LineReader(0)
    while not reader.eof:
        frames = reader.read()
        if frames:
            task = _parse(frames[0])
            if task is not None and isinstance(task.get("id"), str):
                _run_one_task_in_child(task)
            return


def _await_task_invoke(host: _LineReader) -> tuple[bytes, dict[str, Any]] | None:
    """Read host frames until a `task_invoke`. Stale frames (a late
    `ctx_result` for an earlier task) are dropped. None on EOF.
    """
    while not host.eof:
        for frame in host.read():
            msg = _parse(frame)
            if msg is None or msg.get("type") != "task_invoke":
                continue
            task_id = msg.get("id")
            if isinstance(task_id, str) and task_id:
                return frame, msg
            sys.stderr.write("supervisor: task_invoke missing 'id'\n")
    return None


class _Relay:
    """Relays one task between the host channel and the task's private pipes."""

    def __init__(self, task_id: str, task_pid: int, host: _LineReader, to_task_w: int, from_task_r: int) -> None:
        self.task_id = task_id
        self.task_pid = task_pid
        self.host = host
        self.to_task_w = to_task_w
        self.task_out = _LineReader(from_task_r)

    def run(self, wall_clock_s: float) -> int:
        os.set_blocking(self.task_out.fd, False)
        pidfd = os.pidfd_open(self.task_pid)
        sel = selectors.DefaultSelector()
        sel.register(self.task_out.fd, selectors.EVENT_READ, "task")
        sel.register(self.host.fd, selectors.EVENT_READ, "host")
        sel.register(pidfd, selectors.EVENT_READ, "exited")
        deadline = time.monotonic() + wall_clock_s
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                sys.stderr.write(f"supervisor: wall-clock {wall_clock_s}s exceeded for task {self.task_id}\n")
                _send(_failure(self.task_id, "wall_clock_exceeded", "wall_clock_exceeded"))
                return _RELAY_DONE
            ready = {key.data for key, _ in sel.select(remaining)}
            # Task output first: a task_result written just before exit
            # must win over the exit itself.
            if "task" in ready:
                if self._pump_task():
                    return _RELAY_DONE
                if self.task_out.eof:
                    sel.unregister(self.task_out.fd)
            if "host" in ready and (code := self._pump_host()) is not None:
                return code
            if "exited" in ready:
                return self._on_task_exit()

    def _pump_task(self) -> bool:
        """Forward what the task wrote. True once its task_result is out."""
        try:
            frames = self.task_out.read()
        except FrameTooLargeError:
            # The runner refuses an output past the cap itself, so this is a
            # ctx call's frame, or one skill code wrote.
            _send(_failure(self.task_id, "skill_raised", "task_frame_too_large"))
            return True
        for frame in frames:
            msg = _parse(frame)
            if msg is None:
                continue
            kind = msg.get("type")
            if kind == "task_result":
                msg.pop("taskId", None)
                _send({**msg, "id": self.task_id})
                return True
            if kind == "ctx_call":
                call_id, method = msg.get("id"), msg.get("method")
                if isinstance(call_id, str) and call_id and isinstance(method, str) and method:
                    _send(
                        {
                            "type": "ctx_call",
                            "taskId": self.task_id,
                            "id": call_id,
                            "method": method,
                            "args": msg.get("args"),
                        }
                    )
        return False

    def _pump_host(self) -> int | None:
        """Deliver this task's ctx_results. Returns the relay's exit code once it must stop."""
        try:
            frames = self.host.read()
        except FrameTooLargeError:
            sys.stderr.write("supervisor: oversized frame from host\n")
            return _RELAY_HOST_CLOSED
        if self.host.eof:
            return _RELAY_HOST_CLOSED
        for frame in frames:
            msg = _parse(frame)
            if msg is None or msg.get("type") != "ctx_result":
                continue
            if "taskId" not in msg:
                # The host predates task binding and will never tag a reply;
                # waiting would stall every ctx call until the wall clock.
                _send(
                    _failure(self.task_id, "runtime_unavailable", "host_protocol_mismatch: ctx_result without taskId")
                )
                return _RELAY_DONE
            if msg["taskId"] != self.task_id:
                continue
            try:
                _write_all(self.to_task_w, frame + b"\n")
            except BrokenPipeError:
                pass  # task already closed its stdin
        return None

    def _on_task_exit(self) -> int:
        """The task process exited: forward a result it left in the pipe, else report the death."""
        # Bounded: a descendant may still hold the write end and keep writing.
        for _ in range(2 * MAX_FRAME_BYTES // _READ_CHUNK):
            if self._pump_task():
                return _RELAY_DONE
            if self.task_out.eof or self.task_out.drained:
                break
        _, status = os.waitpid(self.task_pid, 0)
        detail = _exit_detail(status)
        sys.stderr.write(f"supervisor: task {self.task_id} exited without a result: {detail}\n")
        # A task process dead of SIGKILL is the cgroup's OOM killer's work,
        # short of the skill killing itself: nothing here kills a task before
        # reporting its wall clock.
        oom = os.WIFSIGNALED(status) and os.WTERMSIG(status) == signal.SIGKILL
        _send(_failure(self.task_id, "memory_exceeded" if oom else "skill_raised", f"child_died: {detail}"))
        return _RELAY_DONE


def _relay(status_w: int) -> int:
    """Body of the relay process. Returns its exit code."""
    to_task_r, to_task_w = os.pipe()
    from_task_r, from_task_w = os.pipe()
    dropped_r, dropped_w = os.pipe()
    # Fork the task process before reading anything from the host, so it
    # inherits no host data.
    task_pid = os.fork()
    if task_pid == 0:
        try:
            _task_process(to_task_r, from_task_w, dropped_w)
        except BaseException:
            traceback.print_exc()
        finally:
            # _exit, not sys.exit — skip atexit/finalizers that could
            # double-flush inherited buffers.
            os._exit(0)
    os.close(to_task_r)
    os.close(from_task_w)
    os.close(dropped_w)
    if not os.read(dropped_r, 1):
        # Still privileged, so it takes no task: the supervisor exits.
        return _RELAY_NO_TASK_PROCESS
    os.close(dropped_r)

    host = _LineReader(_HOST_IN)
    try:
        invoke = _await_task_invoke(host)
    except FrameTooLargeError:
        sys.stderr.write("supervisor: oversized frame from host\n")
        return _RELAY_HOST_CLOSED
    if invoke is None:
        return _RELAY_HOST_CLOSED
    frame, task = invoke
    task_id = str(task["id"])
    wall_clock_s = task.get("wallClockS")
    # `not 0 < x` refuses NaN, which fails every comparison; `min` caps
    # infinity and integers too large for a float.
    if not isinstance(wall_clock_s, int | float) or isinstance(wall_clock_s, bool) or not 0 < wall_clock_s:
        wall_clock_s = DEFAULT_WALL_CLOCK_S
    wall_clock_s = min(wall_clock_s, MAX_WALL_CLOCK_S)
    _write_all(status_w, json.dumps({"id": task_id, "wallClockS": wall_clock_s}).encode())
    os.close(status_w)
    try:
        _write_all(to_task_w, frame + b"\n")
    except BrokenPipeError:
        pass  # task process died before its task arrived; the exit path reports it
    return _Relay(task_id, task_pid, host, to_task_w, from_task_r).run(wall_clock_s)


def _read_all(fd: int) -> bytes:
    chunks: list[bytes] = []
    while chunk := os.read(fd, _READ_CHUNK):
        chunks.append(chunk)
    os.close(fd)
    return b"".join(chunks)


def _serve_one_task(bridge: _Bridge | None, stderr_pipe_size: int | None) -> bool:
    """Fork a relay, wait for it to serve one task, then clear the task's
    processes and confirm with `task_exited`. False once the host closed
    the channel.
    """
    # The task process closes every inherited fd and reuses the numbers.
    # Garbage inherited from here that owns an fd would close the task's
    # reused fd when a GC pass in the task finalizes it, so none may cross
    # the fork.
    gc.collect()
    status_r, status_w = os.pipe()
    relay_pid = os.fork()
    if relay_pid == 0:
        code = 1
        try:
            os.close(status_r)
            if bridge is not None:
                # Held here, the control socket would hide the supervisor's death from the bridge.
                os.close(bridge.control)
                os.close(bridge.pidfd)
            code = _relay(status_w)
        except BaseException:
            traceback.print_exc()
        finally:
            os._exit(code)
    os.close(status_w)

    header = _parse(_read_all(status_r))
    if header is None:
        # The relay exited without taking a task: the host closed the channel.
        _, status = os.waitpid(relay_pid, 0)
        _sweep_descendants(SWEEP_DEADLINE_S, bridge)
        if not (os.WIFEXITED(status) and os.WEXITSTATUS(status) == _RELAY_HOST_CLOSED):
            sys.stderr.write(f"supervisor: relay exited before taking a task: {_exit_detail(status)}\n")
        return False

    task_id = str(header["id"])
    wall_clock_s = float(header["wallClockS"])
    host_closed = False
    try:
        status = _wait_with_timeout(relay_pid, wall_clock_s + RELAY_GRACE_S)
    except TimeoutError:
        sys.stderr.write(f"supervisor: relay for task {task_id} unresponsive; killing it\n")
        _kill_and_reap(relay_pid)
    except OSError as e:
        if e.errno != errno.ECHILD:
            _kill_and_reap(relay_pid)
    else:
        host_closed = os.WIFEXITED(status) and os.WEXITSTATUS(status) == _RELAY_HOST_CLOSED
        if not os.WIFEXITED(status) or os.WEXITSTATUS(status) not in (_RELAY_DONE, _RELAY_HOST_CLOSED):
            sys.stderr.write(f"supervisor: relay for task {task_id} died: {_exit_detail(status)}\n")

    if not _sweep_descendants(SWEEP_DEADLINE_S, bridge):
        # The worker can't be proven clean; exiting closes the host
        # channel, and the host discards the worker.
        raise SystemExit(1)
    if host_closed:
        return False
    if not _wipe() or not _restore_stderr_pipe(stderr_pipe_size):
        raise SystemExit(1)
    if bridge is not None and not _reset_bridge(bridge):
        # A later task would have no egress, or this one's open connections.
        sys.stderr.write("supervisor: the egress bridge is gone or does not answer\n")
        raise SystemExit(1)
    _send({"type": "task_exited", "id": task_id})
    return True


def main() -> None:
    """Start the egress bridge, announce the protocol version, then serve
    tasks until the host closes stdin. Never reads the host channel itself —
    each task's relay does.
    """
    if gap := _isolation_gap():
        sys.stderr.write(f"supervisor: refusing to serve tasks in this session: {gap}\n")
        raise SystemExit(1)
    prctl(PR_SET_CHILD_SUBREAPER, 1)
    prctl(PR_SET_DUMPABLE, 0)
    bridge = _start_bridge()
    stderr_pipe_size = _stderr_pipe_size()
    try:
        _send({"type": "supervisor_ready", "protocolVersion": PROTOCOL_VERSION})
        while _serve_one_task(bridge, stderr_pipe_size):
            pass
    finally:
        if bridge is not None:
            _kill_bridge(bridge)


if __name__ == "__main__":
    main()

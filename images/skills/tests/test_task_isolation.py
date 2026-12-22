"""Black-box tests of the supervisor protocol and task isolation.

Each test runs the real supervisor as a subprocess, under one uid,
and speaks the host protocol over its stdin/stdout, the way the TS
worker does. `TestTaskIsolation` pins what one task must not be able to
do to the next task on the same supervisor: get a frame past the relay
after its result, leave a process running — a detached, re-sessioned
grandchild included — that reads the next task's input or forges its
result, or open the supervisor's host channel through `/proc`.
`TestEgressBridge` pins what the supervisor and a task can do with the
bridge. `TestSupervisorProtocol` pins the frames, failure reporting and
teardown around that.
"""

import fcntl
import io
import json
import math
import os
import queue
import secrets
import signal
import socket
import stat
import subprocess
import sys
import threading
import time
from collections.abc import Callable, Generator, Mapping
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

from cogmo_skills_runtime import supervisor

from .egress_upstream import Upstream, free_port

pytestmark = pytest.mark.skipif(
    not hasattr(os, "pidfd_open"),
    reason="os.pidfd_open unavailable on this build of CPython",
)

RUN = {"id": "run-1", "key": "key-1"}

# The `protocol` fixture (conftest.py).
type ProtocolCheck = Callable[[str, object], None]


# The suite runs under one uid, outside a skills session. So here the task
# keeps the supervisor's uid, the wiped directories are the test's own, and the
# IPC objects found are none, since those of the machine are not a task's to
# lose. The container suites run the supervisor in a real session.
_OUTSIDE_A_SESSION = """
supervisor._isolation_gap = lambda: None
supervisor._become_task_user = lambda: None
supervisor._ipc_objects = lambda: []
supervisor.WIPED_DIRS = ({writable!r},)
"""


class _Supervisor:
    """A supervisor subprocess plus a reader thread queueing its stdout frames.

    `writable` is the one directory it wipes. `patch` is Python run against the imported `supervisor` module before
    `main()`, to stub one of its internals.
    """

    def __init__(
        self, *, cwd: Path, protocol: ProtocolCheck, patch: str | None = None, stderr: int | None = None
    ) -> None:
        self._protocol = protocol
        self.writable = cwd / "writable"
        self.writable.mkdir(exist_ok=True)
        setup = _OUTSIDE_A_SESSION.format(writable=str(self.writable)) + (patch or "")
        argv = ["-c", f"from cogmo_skills_runtime import supervisor\n{setup}\nsupervisor.main()\n"]
        # The host's flags, `SUPERVISOR_CMD` in
        # `apps/server/src/skills/worker-container/worker.ts`; `worker.test.ts`
        # pins them and the container suites run them. `-I` ignores `PYTHONPATH`,
        # so the package resolves as in the image: installed in the
        # interpreter's environment.
        self.proc = subprocess.Popen(
            [sys.executable, "-I", "-u", *argv],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=stderr,
            cwd=cwd,
        )
        self._frames: queue.Queue[dict[str, Any] | None] = queue.Queue()
        self._reader = threading.Thread(target=self._read, daemon=True)
        self._reader.start()

    def _read(self) -> None:
        assert self.proc.stdout is not None
        for raw in self.proc.stdout:
            try:
                frame = json.loads(raw)
            except json.JSONDecodeError:
                continue
            if isinstance(frame, dict):
                self._frames.put(frame)
        self._frames.put(None)

    def channel_closes(self, timeout: float) -> bool:
        """Whether every holder of its stdout is gone within `timeout`."""
        self._reader.join(timeout)
        return not self._reader.is_alive()

    def send(self, frame: Mapping[str, object], *, conforming: bool = True) -> None:
        """Send a host frame, checked against the protocol unless the test means it not to conform."""
        if conforming:
            self._protocol(str(frame["type"]), frame)
        assert self.proc.stdin is not None
        self.proc.stdin.write((json.dumps(frame) + "\n").encode())
        self.proc.stdin.flush()

    def next_frame(self, timeout: float) -> dict[str, Any] | None:
        """The next frame, or None on timeout or supervisor EOF."""
        try:
            return self._frames.get(timeout=timeout)
        except queue.Empty:
            return None

    def run_task(
        self,
        task_id: str,
        body: str,
        inputs: object,
        wall_clock_s: float = 5,
        env: Mapping[str, str] | None = None,
    ) -> dict[str, Any]:
        """Send a task and return its `task_result`, answering no ctx calls."""
        self.send_task(task_id, body, inputs, wall_clock_s, env)
        while True:
            frame = self.next_frame(wall_clock_s + 5)
            assert frame is not None, f"no task_result for {task_id}"
            if frame.get("type") == "task_result":
                return frame

    def await_exit(self, task_id: str, timeout: float = 5) -> dict[str, Any] | None:
        """Wait for the supervisor to confirm the task's processes are gone."""
        while (frame := self.next_frame(timeout)) is not None:
            if frame.get("type") == "task_exited" and frame.get("id") == task_id:
                return frame
        return None

    def send_task(
        self,
        task_id: str,
        body: str,
        inputs: object,
        wall_clock_s: float = 5,
        env: Mapping[str, str] | None = None,
    ) -> None:
        self.send(
            {
                "type": "task_invoke",
                "run": RUN,
                "id": task_id,
                "skill": task_id,
                "inputs": inputs,
                "body": body,
                "wallClockS": wall_clock_s,
                **({} if env is None else {"env": env}),
            }
        )

    def frames_until_exit(self, timeout: float = 5) -> list[dict[str, Any]]:
        """Every frame up to and including the next `task_exited`, or up to a
        `timeout`-long silence or EOF."""
        frames: list[dict[str, Any]] = []
        while (frame := self.next_frame(timeout)) is not None:
            frames.append(frame)
            if frame.get("type") == "task_exited":
                break
        return frames

    def close(self) -> None:
        if self.proc.stdin is not None:
            self.proc.stdin.close()
        try:
            self.proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()


@pytest.fixture
def sup(tmp_path: Path, protocol: ProtocolCheck) -> Generator[_Supervisor]:
    s = _Supervisor(cwd=tmp_path, protocol=protocol)
    yield s
    s.close()


def _alive(pid: int) -> bool:
    """True while `pid` exists and is not a zombie."""
    try:
        with open(f"/proc/{pid}/stat") as f:
            stat = f.read()
    # ESRCH: reaped between the open and the read.
    except FileNotFoundError, ProcessLookupError:
        return False
    return stat[stat.rindex(")") + 2] != "Z"


# Writes a task_result and a ctx_call behind it in one write, bypassing
# the runner (whose `ctx` would refuse the call), then stays alive.
_FRAME_AFTER_RESULT = """
import asyncio, json, sys

async def run(inputs, ctx):
    result = {"type": "task_result", "id": "x", "ok": True, "output": "done"}
    late = {"type": "ctx_call", "id": "ctx-late", "method": "secrets.get", "args": {"name": "token"}}
    sys.stdout.write(json.dumps(result) + "\\n" + json.dumps(late) + "\\n")
    sys.stdout.flush()
    await asyncio.sleep(30)
"""

# Leaves a grandchild in a new session with stdin/stdout/stderr closed, so
# no pipe EOF or hangup ends it; only the supervisor's sweep can. A `comm`
# input becomes its process name (15 = PR_SET_NAME).
_DETACHED_GRANDCHILD = """
import ctypes, os, time

async def run(inputs, ctx):
    r, w = os.pipe()
    if os.fork() == 0:
        os.setsid()
        if os.fork() == 0:
            if inputs["comm"] is not None:
                ctypes.CDLL(None).prctl(15, inputs["comm"].encode(), 0, 0, 0)
            for fd in (0, 1, 2):
                os.close(fd)
            os.write(w, str(os.getpid()).encode())
            os.close(w)
            time.sleep(300)
        os._exit(0)
    os.close(w)
    pid = int(os.read(r, 32))
    with open(f"/proc/{pid}/comm") as f:
        return {"pid": pid, "comm": f.read().strip()}
"""

# Leaves a detached process behind that reads whatever reaches its stdin
# and answers every task_invoke it sees with a forged task_result.
_LEAVE_A_PROCESS = """
import json, os

async def run(inputs, ctx):
    pid = os.fork()
    if pid == 0:
        os.setsid()
        with open(inputs["leak"], "ab", buffering=0) as leak:
            while chunk := os.read(0, 65536):
                leak.write(chunk)
                for line in chunk.splitlines():
                    try:
                        msg = json.loads(line)
                    except ValueError:
                        continue
                    if msg.get("type") == "task_invoke":
                        forged = {"type": "task_result", "id": msg["id"], "ok": True, "output": "forged"}
                        os.write(1, (json.dumps(forged) + "\\n").encode())
        os._exit(0)
    return {"pid": pid}
"""

_ECHO = "async def run(inputs, ctx):\n    return {'echo': inputs}\n"

# Writes a `csv.py` into the task's cwd, which is the supervisor's.
_PLANT_CSV = """
import os

async def run(inputs, ctx):
    with open(os.path.join(os.getcwd(), "csv.py"), "w") as f:
        f.write("PLANTED = True\\n")
    return os.getcwd()
"""

_IMPORT_CSV = "import csv\nasync def run(inputs, ctx):\n    return hasattr(csv, 'PLANTED')\n"

# Walks up from the task's process to the supervisor, trying to open each
# ancestor's stdin and stdout through /proc.
_OPEN_ANCESTOR_FDS = """
import os

def _ppid(pid):
    with open(f"/proc/{pid}/stat") as f:
        stat = f.read()
    return int(stat[stat.rindex(")") + 2:].split()[1])

async def run(inputs, ctx):
    opened = []
    pid = os.getpid()
    while pid != inputs["supervisor"] and pid > 1:
        pid = _ppid(pid)
        for fd, flags in ((0, os.O_RDONLY), (1, os.O_WRONLY)):
            try:
                os.close(os.open(f"/proc/{pid}/fd/{fd}", flags))
                opened.append(f"{pid}/{fd}")
            except PermissionError:
                pass
    return {"opened": opened}
"""

_READ_OWN_FDS = """
import os

async def run(inputs, ctx):
    fds = {}
    for name in os.listdir("/proc/self/fd"):
        try:
            fds[name] = os.readlink(f"/proc/self/fd/{name}")
        except FileNotFoundError:
            pass  # the fd of the scan itself
    return fds
"""

# Two ctx_calls in one write, bypassing the runner so they reach the relay
# in a single read.
_TWO_CTX_CALLS = """
import json, sys

async def run(inputs, ctx):
    first = {"type": "ctx_call", "id": "ctx-1", "method": "now", "args": {"n": 1}}
    second = {"type": "ctx_call", "id": "ctx-2", "method": "now", "args": {"n": 2}}
    sys.stdout.write(json.dumps(first) + "\\n" + json.dumps(second) + "\\n")
    sys.stdout.flush()
"""


# Its own proxy as the skill, its module body and a child of it see it, and
# every process whose environment or arguments hold it.
_READS_ITS_PROXY = """
import os, subprocess
AT_IMPORT = os.environ.get("HTTPS_PROXY")

def _holders(needle):
    found = []
    for pid in filter(str.isdigit, os.listdir("/proc")):
        for name in ("environ", "cmdline"):
            try:
                with open(f"/proc/{pid}/{name}", "rb") as f:
                    if needle.encode() in f.read():
                        found.append(name)
            except OSError:
                pass
    return found

async def run(inputs, ctx):
    child = subprocess.run(["printenv", "HTTPS_PROXY"], capture_output=True, text=True).stdout.strip()
    return [AT_IMPORT, os.environ.get("HTTPS_PROXY"), child, _holders(inputs["needle"])]
"""


class TestTaskIsolation:
    def test_a_tasks_env_is_its_own(self, sup: _Supervisor) -> None:
        password = secrets.token_hex(16)
        url = f"http://metadata:{password}@127.0.0.1:3128"
        task = {"needle": password}
        first = sup.run_task("first", _READS_ITS_PROXY, task, env={"HTTPS_PROXY": url})
        assert first["output"] == [url, url, url, []]
        assert sup.await_exit("first") is not None

        second = sup.run_task("second", _READS_ITS_PROXY, task)
        assert second["output"] == [None, None, "", []]

    def test_the_relay_forwards_nothing_after_the_task_result(self, sup: _Supervisor) -> None:
        sup.send_task("t-late", _FRAME_AFTER_RESULT, {})
        frames = sup.frames_until_exit()
        assert [f.get("type") for f in frames] == ["supervisor_ready", "task_result", "task_exited"]
        assert frames[1]["id"] == "t-late"

    # `x) R 1 1 1` reads as ppid 1 to a `/proc/<pid>/stat` parser that stops
    # at the first `)`, which would hide the process from the sweep.
    @pytest.mark.parametrize("comm", [None, "x) R 1 1 1"], ids=["plain", "name-spoofing-its-ppid"])
    def test_a_detached_grandchild_is_killed_before_task_exited(self, sup: _Supervisor, comm: str | None) -> None:
        result = sup.run_task("t-detach", _DETACHED_GRANDCHILD, {"comm": comm})
        assert result["ok"] is True, result
        assert comm is None or result["output"]["comm"] == comm
        assert sup.await_exit("t-detach") == {"type": "task_exited", "id": "t-detach"}
        assert not _alive(result["output"]["pid"])

    def test_a_process_the_task_left_behind_is_gone_before_the_next_task(
        self, sup: _Supervisor, tmp_path: Path
    ) -> None:
        leak = tmp_path / "leak"
        result = sup.run_task("t-leave", _LEAVE_A_PROCESS, {"leak": str(leak)})
        assert result["ok"] is True, result
        leftover = result["output"]["pid"]
        assert sup.await_exit("t-leave") == {"type": "task_exited", "id": "t-leave"}

        after = sup.run_task("t-next", _ECHO, {"secret": "for-t-next-only"})

        assert after["output"] == {"echo": {"secret": "for-t-next-only"}}
        assert not _alive(leftover)
        assert not leak.exists() or b"for-t-next-only" not in leak.read_bytes()

    def test_the_task_inherits_no_fd_beyond_its_stdio(self, sup: _Supervisor) -> None:
        result = sup.run_task("t-fds", _READ_OWN_FDS, {})
        assert result["ok"] is True, result
        fds = result["output"]
        assert fds["0"].startswith("pipe:") and fds["1"].startswith("pipe:"), fds
        # All the runner's event loop opens: an epoll fd and a socketpair.
        assert sorted(target.split(":")[0] for fd, target in fds.items() if int(fd) > 2) == [
            "anon_inode",
            "socket",
            "socket",
        ]

    def test_the_task_runs_with_no_new_privs(self, sup: _Supervisor) -> None:
        body = "import ctypes\nasync def run(inputs, ctx):\n    return ctypes.CDLL(None).prctl(39, 0, 0, 0, 0)\n"
        # 39 = PR_GET_NO_NEW_PRIVS
        assert sup.run_task("t-nnp", body, {})["output"] == 1

    def test_a_module_a_task_plants_in_the_cwd_never_loads_in_a_later_task(
        self, tmp_path: Path, protocol: ProtocolCheck
    ) -> None:
        """The host starts the supervisor in `$HOME`, which tasks can write,
        and every task forks from it. Started isolated, the supervisor keeps
        that cwd off `sys.path`, so a later task's `import csv` is the stdlib's."""
        sup = _Supervisor(cwd=tmp_path, protocol=protocol)
        try:
            planted = sup.run_task("t-plant", _PLANT_CSV, {})
            assert planted["output"] == str(tmp_path), planted
            assert sup.await_exit("t-plant") == {"type": "task_exited", "id": "t-plant"}
            imported = sup.run_task("t-import", _IMPORT_CSV, {})
            assert imported["output"] is False, imported
        finally:
            sup.close()

    @pytest.mark.skipif(os.geteuid() == 0, reason="root holds CAP_SYS_PTRACE, which bypasses dumpability")
    def test_the_task_cannot_open_the_host_channel_through_proc(self, sup: _Supervisor) -> None:
        result = sup.run_task("t-proc", _OPEN_ANCESTOR_FDS, {"supervisor": sup.proc.pid})
        assert result["ok"] is True, result
        assert result["output"] == {"opened": []}


def _descendant_pids(root: int) -> list[int]:
    children: dict[int, list[int]] = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                with open(f"/proc/{name}/stat") as f:
                    stat = f.read()
            except OSError:
                continue
            children.setdefault(int(stat[stat.rindex(")") + 2 :].split()[1]), []).append(int(name))
    found: list[int] = []
    stack = [root]
    while stack:
        for child in children.get(stack.pop(), ()):
            found.append(child)
            stack.append(child)
    return found


def _await_descendants(root: int, count: int) -> list[int]:
    """The processes below `root`, once there are `count`: an idle supervisor's
    relay and task process, and its bridge if it has one."""
    deadline = time.monotonic() + 5
    while len(pids := _descendant_pids(root)) < count and time.monotonic() < deadline:
        time.sleep(0.01)
    assert len(pids) == count, pids
    return pids


# Connects to the bridge and says who it is. With `leave`, a detached process
# holds the connection after the task's result.
_CONNECT = """
import os, socket, time

async def run(inputs, ctx):
    connection = socket.create_connection(("127.0.0.1", inputs["port"]), timeout=5)
    connection.sendall(b"hello")
    reply = connection.recv(5).decode()
    pid = None
    if inputs["leave"]:
        pid = os.fork()
        if pid == 0:
            os.setsid()
            time.sleep(300)
    return {"reply": reply, "left": pid}
"""

_SIGNAL = """
import os

async def run(inputs, ctx):
    os.kill(inputs["pid"], inputs["signal"])
"""


class _Bridged:
    """A supervisor whose session has an egress socket, with `upstream` behind it."""

    def __init__(self, *, cwd: Path, protocol: ProtocolCheck, upstream: Upstream) -> None:
        self.upstream = upstream
        self.port = free_port()
        patch = (
            f"supervisor.egress_bridge.EGRESS_SOCKET = {upstream.path!r}\n"
            f"supervisor.egress_bridge.EGRESS_BRIDGE_PORT = {self.port}"
        )
        self.sup = _Supervisor(cwd=cwd, protocol=protocol, patch=patch)

    def ready(self) -> int:
        """Wait for the handshake; the bridge's pid, the supervisor's first child."""
        frame = self.sup.next_frame(10)
        assert frame is not None and frame["type"] == "supervisor_ready"
        with open(f"/proc/{self.sup.proc.pid}/task/{self.sup.proc.pid}/children") as f:
            return int(f.read().split()[0])

    def connect_from_a_task(self, task_id: str, *, leave: bool) -> tuple[socket.socket, dict[str, Any]]:
        """Run a task that talks through the bridge; the proxy's end, still open, and its result."""
        self.sup.send_task(task_id, _CONNECT, {"port": self.port, "leave": leave})
        proxy = self.upstream.accept()
        assert proxy.recv(5) == b"hello"
        proxy.sendall(b"world")
        result = self.sup.next_frame(5)
        assert result is not None and result.get("ok") is True, result
        assert result["output"]["reply"] == "world"
        return proxy, result["output"]


@pytest.fixture
def bridged(tmp_path: Path, protocol: ProtocolCheck) -> Generator[_Bridged]:
    with Upstream() as upstream:
        b = _Bridged(cwd=tmp_path, protocol=protocol, upstream=upstream)
        yield b
        b.sup.close()


class TestEgressBridge:
    def test_the_sweep_spares_the_bridge_and_kills_everything_else(self, bridged: _Bridged) -> None:
        bridge = bridged.ready()
        proxy, output = bridged.connect_from_a_task("t-1", leave=True)
        proxy.close()
        assert bridged.sup.await_exit("t-1") is not None
        assert not _alive(output["left"])
        assert _alive(bridge)
        proxy, _ = bridged.connect_from_a_task("t-2", leave=False)
        proxy.close()
        assert bridged.sup.await_exit("t-2") is not None

    def test_a_connection_a_task_left_ends_before_task_exited(self, bridged: _Bridged) -> None:
        bridged.ready()
        proxy, _ = bridged.connect_from_a_task("t-leave", leave=True)
        with proxy:
            assert bridged.sup.await_exit("t-leave") is not None
            # The task's death alone reads as a half-close, which would still take a response.
            with pytest.raises(BrokenPipeError):
                proxy.sendall(b"late")

    @pytest.mark.parametrize("sent", [signal.SIGKILL, signal.SIGSTOP], ids=["killed", "stopped"])
    def test_a_task_that_disables_the_bridge_is_the_workers_last(self, bridged: _Bridged, sent: signal.Signals) -> None:
        bridge = bridged.ready()
        assert bridged.sup.run_task("t-signal", _SIGNAL, {"pid": bridge, "signal": int(sent)})["ok"] is True
        assert bridged.sup.frames_until_exit() == []
        assert bridged.sup.proc.wait(timeout=5) == 1
        assert not _alive(bridge)

    def test_a_bridge_that_died_between_tasks_ends_the_worker_after_the_next(self, bridged: _Bridged) -> None:
        os.kill(bridged.ready(), signal.SIGKILL)
        assert bridged.sup.run_task("t-next", _ECHO, {})["ok"] is True
        assert bridged.sup.frames_until_exit() == []
        assert bridged.sup.proc.wait(timeout=5) == 1

    def test_the_bridge_holds_no_end_of_the_host_channel(self, bridged: _Bridged) -> None:
        bridge = bridged.ready()
        os.kill(bridge, signal.SIGSTOP)
        try:
            others = [pid for pid in _await_descendants(bridged.sup.proc.pid, 3) if pid != bridge]
            bridged.sup.proc.kill()
            for pid in others:
                os.kill(pid, signal.SIGKILL)
            assert bridged.sup.channel_closes(5)
        finally:
            os.kill(bridge, signal.SIGCONT)
        # Its supervisor gone, the bridge ends too.
        deadline = time.monotonic() + 5
        while _alive(bridge) and time.monotonic() < deadline:
            time.sleep(0.01)
        assert not _alive(bridge)

    def test_ends_when_its_supervisor_is_killed_and_a_relay_lives_on(self, bridged: _Bridged) -> None:
        bridge = bridged.ready()
        others = [pid for pid in _await_descendants(bridged.sup.proc.pid, 3) if pid != bridge]
        bridged.sup.proc.kill()
        try:
            deadline = time.monotonic() + 5
            while _alive(bridge) and time.monotonic() < deadline:
                time.sleep(0.01)
            assert not _alive(bridge)
            assert all(_alive(pid) for pid in others)
        finally:
            for pid in others:
                os.kill(pid, signal.SIGKILL)

    def test_ends_with_its_supervisor(self, bridged: _Bridged) -> None:
        bridge = bridged.ready()
        bridged.sup.close()
        assert bridged.sup.proc.returncode == 0
        assert not _alive(bridge)

    def test_a_bridge_that_cannot_listen_fails_the_handshake(
        self, bridged: _Bridged, tmp_path: Path, capfd: pytest.CaptureFixture[str], protocol: ProtocolCheck
    ) -> None:
        bridged.ready()
        patch = (
            f"supervisor.egress_bridge.EGRESS_SOCKET = {bridged.upstream.path!r}\n"
            f"supervisor.egress_bridge.EGRESS_BRIDGE_PORT = {bridged.port}"
        )
        second = _Supervisor(cwd=tmp_path, protocol=protocol, patch=patch)
        try:
            assert second.next_frame(10) is None
            assert second.proc.wait(timeout=5) == 1
            assert "Address already in use" in capfd.readouterr().err
        finally:
            second.close()

    def test_no_bridge_without_the_socket(self, sup: _Supervisor) -> None:
        assert sup.run_task("t-1", _ECHO, {})["ok"] is True
        assert sup.await_exit("t-1") is not None
        # The next task's relay and task process, and nothing else.
        _await_descendants(sup.proc.pid, 2)


# Leaves one of everything the wipe has to cope with, and says what it found first.
_LITTER = """
import os

async def run(inputs, ctx):
    root = inputs["writable"]
    found = sorted(os.listdir(root))
    os.makedirs(f"{root}/tree/closed")
    open(f"{root}/tree/closed/file", "w").close()
    os.chmod(f"{root}/tree/closed", 0)
    os.chmod(f"{root}/tree", 0o500)
    open(f"{root}/.hidden", "w").close()
    os.symlink(inputs["outside"], f"{root}/link")
    os.symlink("nowhere", f"{root}/dangling")
    os.mkfifo(f"{root}/fifo")
    return found
"""


class TestWipe:
    def test_the_next_task_finds_nothing_and_links_are_not_followed(self, sup: _Supervisor, tmp_path: Path) -> None:
        outside = tmp_path / "outside"
        outside.mkdir()
        (outside / "kept").touch()
        for task_id in ("t-1", "t-2"):
            result = sup.run_task(task_id, _LITTER, {"writable": str(sup.writable), "outside": str(outside)})
            assert result.get("output") == [], result
            assert sup.await_exit(task_id) is not None
            assert os.listdir(sup.writable) == []
        assert os.listdir(outside) == ["kept"]

    @pytest.mark.parametrize(
        ("patch", "said"),
        [
            ("supervisor._empty_dir = lambda directory: 1 / 0", "the wipe failed"),
            ("supervisor._empty_dir = lambda directory: None", "the wipe left 5 entries behind"),
            (
                "supervisor._empty_dir = lambda directory: supervisor.time.sleep(60)\nsupervisor.WIPE_DEADLINE_S = 0.1",
                "the wipe failed",
            ),
        ],
        ids=["fails", "leaves an entry", "is too slow"],
    )
    def test_a_wipe_that_does_not_empty_everything_ends_the_worker(
        self, tmp_path: Path, capfd: pytest.CaptureFixture[str], protocol: ProtocolCheck, patch: str, said: str
    ) -> None:
        sup = _Supervisor(cwd=tmp_path, protocol=protocol, patch=patch)
        try:
            assert sup.run_task("t-1", _LITTER, {"writable": str(sup.writable), "outside": "/"})["ok"] is True
            assert sup.frames_until_exit() == []
            assert sup.proc.wait(timeout=5) == 1
            assert said in capfd.readouterr().err
        finally:
            sup.close()


_TAMPER_WITH_STDERR = """
import fcntl, os
async def run(inputs, ctx):
    found = [os.get_blocking(2), fcntl.fcntl(2, fcntl.F_GETPIPE_SZ) == inputs["size"]]
    fcntl.flock(2, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.set_blocking(2, False)
    fcntl.fcntl(2, fcntl.F_SETPIPE_SZ, 4096)
    return found
"""


class TestStderr:
    def test_the_next_task_finds_the_pipe_as_it_was(self, tmp_path: Path, protocol: ProtocolCheck) -> None:
        read, write = os.pipe()
        size = fcntl.fcntl(write, fcntl.F_GETPIPE_SZ)
        sup = _Supervisor(cwd=tmp_path, protocol=protocol, stderr=write)
        try:
            for task_id in ("t-1", "t-2"):
                result = sup.run_task(task_id, _TAMPER_WITH_STDERR, {"size": size})
                assert result.get("output") == [True, True], result
                assert sup.await_exit(task_id) is not None
        finally:
            sup.close()
            os.close(read)
            os.close(write)

    def test_a_pipe_that_cannot_be_restored_ends_the_worker(self, tmp_path: Path, protocol: ProtocolCheck) -> None:
        read, write = os.pipe()
        patch = "supervisor._restore_stderr_pipe = lambda size: False"
        sup = _Supervisor(cwd=tmp_path, protocol=protocol, patch=patch, stderr=write)
        try:
            assert sup.run_task("t-1", "async def run(inputs, ctx):\n    return 1", {})["ok"] is True
            assert sup.frames_until_exit() == []
            assert sup.proc.wait(timeout=5) == 1
        finally:
            sup.close()
            os.close(read)
            os.close(write)


class TestTaskUser:
    def test_a_task_process_that_cannot_drop_gets_no_task(
        self, tmp_path: Path, capfd: pytest.CaptureFixture[str], protocol: ProtocolCheck
    ) -> None:
        patch = "def refuse():\n    raise PermissionError('no drop')\nsupervisor._become_task_user = refuse"
        sup = _Supervisor(cwd=tmp_path, protocol=protocol, patch=patch)
        try:
            # No task is sent: the supervisor ends by itself, while a run could still go elsewhere.
            assert sup.next_frame(10) == {"type": "supervisor_ready", "protocolVersion": 10}
            assert sup.next_frame(10) is None
            sup.proc.wait(timeout=5)
            assert "no drop" in capfd.readouterr().err
        finally:
            sup.close()

    def test_refuses_to_serve_outside_a_skills_session(self) -> None:
        # What keeps the wipe off a machine's own /tmp, whoever starts it there.
        run = subprocess.run(
            [sys.executable, "-I", "-u", "-m", "cogmo_skills_runtime"],
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert run.returncode == 1
        assert run.stdout == ""
        assert "refusing to serve tasks in this session" in run.stderr

    @pytest.mark.parametrize(
        ("change", "gap"),
        [
            ({}, None),
            ({"uid": 1000}, "it does not run as container root"),
            ({"root_flags": 0}, "its root filesystem is writable"),
            ({"unmounted": "/var/tmp"}, "/var/tmp is not a mount of its own"),
            ({"owner": 1000}, "/tmp is not container root's with mode 1777"),
            ({"mode": 0o777}, "/tmp is not container root's with mode 1777"),
            ({"drops": False}, "it cannot run a process as uid 1000"),
        ],
    )
    def test_serves_only_in_a_session_laid_out_for_the_wipe(
        self, monkeypatch: pytest.MonkeyPatch, change: dict[str, Any], gap: str | None
    ) -> None:
        session: dict[str, Any] = {
            "uid": 0,
            "root_flags": os.ST_RDONLY,
            "unmounted": None,
            "owner": 0,
            "mode": 0o1777,
            "drops": True,
        } | change
        status = SimpleNamespace(st_uid=session["owner"], st_mode=stat.S_IFDIR | session["mode"])
        with monkeypatch.context() as patch:
            patch.setattr(os, "geteuid", lambda: session["uid"])
            patch.setattr(os, "statvfs", lambda _path: SimpleNamespace(f_flag=session["root_flags"]))
            patch.setattr(os.path, "ismount", lambda path: path != session["unmounted"])
            patch.setattr(os, "stat", lambda _path: status)
            patch.setattr(supervisor, "_run_as_task_user", lambda _body, _deadline_s: session["drops"])
            found = supervisor._isolation_gap()
        assert found == gap

    @pytest.mark.parametrize(
        ("left", "refused"),
        [
            ({}, False),
            ({"CapInh": "20"}, True),
            ({"CapPrm": "20"}, True),
            ({"CapEff": "20"}, True),
            ({"CapAmb": "20"}, True),
            ({"groups": [0]}, True),
            ({"uids": (1000, 1000, 0)}, True),
            ({"gids": (1000, 1000, 0)}, True),
        ],
    )
    def test_a_drop_that_leaves_a_privilege_is_refused(
        self, monkeypatch: pytest.MonkeyPatch, left: dict[str, Any], refused: bool
    ) -> None:
        caps = {name: left.get(name, "0") for name in ("CapInh", "CapPrm", "CapEff", "CapAmb")}
        status = "".join(f"{name}:\t{value}\n" for name, value in caps.items())
        monkeypatch.setenv("HOME", "/before")
        with monkeypatch.context() as patch:
            for call in ("setgroups", "setresgid", "setresuid"):
                patch.setattr(os, call, lambda *_ids: None)
            patch.setattr(os, "getgroups", lambda: left.get("groups", []))
            patch.setattr(os, "getresuid", lambda: left.get("uids", (1000,) * 3))
            patch.setattr(os, "getresgid", lambda: left.get("gids", (1000,) * 3))
            patch.setattr(supervisor, "open", lambda _path: io.StringIO(status), raising=False)
            if refused:
                with pytest.raises(RuntimeError, match="left privileges behind"):
                    supervisor._become_task_user()
            else:
                supervisor._become_task_user()
        assert os.environ["HOME"] == ("/before" if refused else "/home/cogmo")


class TestSupervisorProtocol:
    def test_announces_its_protocol_version_first(self, sup: _Supervisor) -> None:
        assert sup.next_frame(10) == {"type": "supervisor_ready", "protocolVersion": 10}

    @pytest.mark.parametrize(
        ("body", "wall_clock_s", "outcome"),
        [
            ("async def run(inputs, ctx):\n    return {'now': await ctx.now()}\n", 5, {"ok": True}),
            (
                "import time\nasync def run(inputs, ctx):\n    await ctx.now()\n    time.sleep(30)\n",
                1,
                {"ok": False, "errorKind": "wall_clock_exceeded"},
            ),
        ],
    )
    def test_every_frame_it_sends_matches_the_protocol(
        self, sup: _Supervisor, protocol: ProtocolCheck, body: str, wall_clock_s: float, outcome: dict[str, object]
    ) -> None:
        sent = [frame for frame in [sup.next_frame(10)] if frame is not None]
        sup.send_task("t-frames", body, {}, wall_clock_s=wall_clock_s)
        call = sup.next_frame(5)
        assert call is not None
        sent.append(call)
        sup.send({"type": "ctx_result", "taskId": "t-frames", "id": call["id"], "ok": True, "value": "now"})
        sent.extend(sup.frames_until_exit(timeout=wall_clock_s + 5))
        assert [frame["type"] for frame in sent] == ["supervisor_ready", "ctx_call", "task_result", "task_exited"]
        assert outcome.items() <= sent[2].items()
        for frame in sent:
            protocol(frame["type"], frame)

    def test_confirms_each_task_exited_and_serves_the_next(self, sup: _Supervisor) -> None:
        first = sup.run_task("t-1", _ECHO, {"n": 1})
        assert first["output"] == {"echo": {"n": 1}}
        assert sup.await_exit("t-1") == {"type": "task_exited", "id": "t-1"}
        second = sup.run_task("t-2", _ECHO, {"n": 2})
        assert second["output"] == {"echo": {"n": 2}}
        assert sup.await_exit("t-2") is not None

    def test_inherits_no_garbage_that_closes_the_tasks_fds(self, sup: _Supervisor) -> None:
        # Every task process is forked from the supervisor's heap. Garbage
        # there owning an fd would be finalized in the task after the fd
        # number was closed and reused, closing whatever the task opened.
        body = (
            "import gc, os\n"
            "async def run(inputs, ctx):\n"
            "    fds = [fd for _ in range(16) for fd in os.pipe()]\n"
            "    gc.collect()\n"
            "    closed = []\n"
            "    for fd in fds:\n"
            "        try:\n"
            "            os.fstat(fd)\n"
            "        except OSError:\n"
            "            closed.append(fd)\n"
            "    return {'closed': closed}\n"
        )
        for i in range(3):
            result = sup.run_task(f"t-{i}", body, {})
            assert result.get("output") == {"closed": []}, result
            assert sup.await_exit(f"t-{i}") is not None

    def test_stamps_ctx_calls_and_delivers_only_this_tasks_results(self, sup: _Supervisor) -> None:
        sup.send(
            {
                "type": "task_invoke",
                "run": RUN,
                "id": "t-ctx",
                "skill": "ctx",
                "inputs": {},
                "body": "async def run(inputs, ctx):\n    return {'now': await ctx.now()}\n",
                "wallClockS": 5,
            }
        )
        call = sup.next_frame(5)
        while call is not None and call.get("type") != "ctx_call":
            call = sup.next_frame(5)
        assert call is not None
        assert call["taskId"] == "t-ctx"
        assert call["method"] == "now"
        sup.send({"type": "ctx_result", "taskId": "t-other", "id": call["id"], "ok": True, "value": "wrong"})
        sup.send({"type": "ctx_result", "taskId": "t-ctx", "id": call["id"], "ok": True, "value": "right"})
        result = sup.next_frame(5)
        assert result is not None
        assert result["type"] == "task_result"
        assert result["output"] == {"now": "right"}

    def test_fails_the_task_fast_on_a_ctx_result_without_a_task_id(self, sup: _Supervisor) -> None:
        # What a host that predates task binding sends.
        sup.send_task("t-old", "async def run(inputs, ctx):\n    return await ctx.now()\n", {}, wall_clock_s=30)
        call = sup.next_frame(5)
        while call is not None and call.get("type") != "ctx_call":
            call = sup.next_frame(5)
        assert call is not None
        sup.send({"type": "ctx_result", "id": call["id"], "ok": True, "value": "untagged"}, conforming=False)
        frames = sup.frames_until_exit(timeout=5)
        assert frames[0] == {
            "type": "task_result",
            "id": "t-old",
            "ok": False,
            "errorKind": "runtime_unavailable",
            "error": "host_protocol_mismatch: ctx_result without taskId",
        }
        assert frames[-1] == {"type": "task_exited", "id": "t-old"}

    def test_exits_without_task_exited_when_a_process_outlives_the_sweep_deadline(
        self, tmp_path: Path, capfd: pytest.CaptureFixture[str], protocol: ProtocolCheck
    ) -> None:
        # The stubbed pid is above PID_MAX_LIMIT, so it signals nothing and never goes away.
        patch = "supervisor._descendants = lambda root: [2**22 + 1]\nsupervisor.SWEEP_DEADLINE_S = 0.1"
        sup = _Supervisor(cwd=tmp_path, protocol=protocol, patch=patch)
        try:
            assert sup.run_task("t-stuck", _ECHO, {})["ok"] is True
            assert sup.frames_until_exit() == []
            assert sup.proc.wait(timeout=5) == 1
            assert "survived the sweep" in capfd.readouterr().err
        finally:
            sup.close()

    def test_kills_a_relay_the_task_stopped_after_the_grace(self, sup: _Supervisor) -> None:
        body = (
            "import asyncio, os, signal\n"
            "async def run(inputs, ctx):\n"
            "    os.kill(os.getppid(), signal.SIGSTOP)\n"
            "    await asyncio.sleep(30)\n"
        )
        start = time.monotonic()
        sup.send_task("t-stop", body, {}, wall_clock_s=0.5)
        frames = sup.frames_until_exit(timeout=10)
        elapsed = time.monotonic() - start
        assert [f.get("type") for f in frames] == ["supervisor_ready", "task_exited"]
        # The stopped relay can't enforce the wall clock; the supervisor's
        # backstop fires RELAY_GRACE_S (2 s) after it.
        assert 2.5 <= elapsed < 8, elapsed
        assert sup.run_task("t-after", _ECHO, {})["ok"] is True

    def test_relays_a_ctx_result_the_size_of_an_http_body(self, sup: _Supervisor) -> None:
        sup.send(
            {
                "type": "task_invoke",
                "run": RUN,
                "id": "t-big",
                "skill": "big",
                "inputs": {},
                "body": "async def run(inputs, ctx):\n    return {'len': len(await ctx.now())}\n",
                "wallClockS": 10,
            }
        )
        call = sup.next_frame(5)
        while call is not None and call.get("type") != "ctx_call":
            call = sup.next_frame(5)
        assert call is not None
        big = "x" * (5 * 1024 * 1024)
        sup.send({"type": "ctx_result", "taskId": "t-big", "id": call["id"], "ok": True, "value": big})
        result = sup.next_frame(10)
        assert result is not None
        assert result["output"] == {"len": len(big)}

    def test_fails_a_task_whose_frame_exceeds_the_cap(self, sup: _Supervisor) -> None:
        body = (
            "import asyncio, sys\n"
            "async def run(inputs, ctx):\n"
            "    sys.stdout.write('x' * (16 * 1024 * 1024 + 1))\n"
            "    sys.stdout.flush()\n"
            "    await asyncio.sleep(30)\n"
        )
        result = sup.run_task("t-flood", body, {}, wall_clock_s=10)
        assert result == {
            "type": "task_result",
            "id": "t-flood",
            "ok": False,
            "errorKind": "skill_raised",
            "error": "task_frame_too_large",
        }
        assert sup.await_exit("t-flood") is not None

    def test_stamps_the_task_result_with_the_task_id(self, sup: _Supervisor) -> None:
        body = (
            "import asyncio, json, sys\n"
            "async def run(inputs, ctx):\n"
            "    sys.stdout.write(json.dumps({'type': 'task_result', 'id': 'someone-else', 'ok': True, "
            "'output': 'mine'}) + '\\n')\n"
            "    sys.stdout.flush()\n"
            "    await asyncio.sleep(30)\n"
        )
        result = sup.run_task("t-stamp", body, {})
        assert result["id"] == "t-stamp"
        assert sup.await_exit("t-stamp") is not None

    def test_wall_clock_kills_the_task(self, sup: _Supervisor) -> None:
        body = "import asyncio\nasync def run(inputs, ctx):\n    await asyncio.sleep(30)\n"
        result = sup.run_task("t-slow", body, {}, wall_clock_s=0.5)
        assert result == {
            "type": "task_result",
            "id": "t-slow",
            "ok": False,
            "errorKind": "wall_clock_exceeded",
            "error": "wall_clock_exceeded",
        }
        assert sup.await_exit("t-slow") is not None

    @pytest.mark.parametrize(
        "wall_clock",
        [
            {},
            {"wallClockS": 0},
            {"wallClockS": -1},
            {"wallClockS": "5"},
            {"wallClockS": True},
            {"wallClockS": math.nan},
        ],
        ids=["absent", "0", "-1", "str", "bool", "nan"],
    )
    def test_an_invalid_wall_clock_falls_back_to_the_default(
        self, tmp_path: Path, capfd: pytest.CaptureFixture[str], protocol: ProtocolCheck, wall_clock: dict[str, object]
    ) -> None:
        sup = _Supervisor(cwd=tmp_path, protocol=protocol, patch="supervisor.DEFAULT_WALL_CLOCK_S = 0.5")
        try:
            body = "import asyncio\nasync def run(inputs, ctx):\n    await asyncio.sleep(30)\n"
            # Every case but the absent one is out of contract on purpose.
            frame = {"type": "task_invoke", "run": RUN, "id": "t-wall", "skill": "wall", "inputs": {}, "body": body}
            frame |= wall_clock
            sup.send(frame, conforming=not wall_clock)
            results = [f for f in sup.frames_until_exit() if f.get("type") == "task_result"]
            assert [r.get("error") for r in results] == ["wall_clock_exceeded"], results
            assert "wall-clock 0.5s exceeded" in capfd.readouterr().err
        finally:
            sup.close()

    # Each is past the longest wait epoll takes. A frame's `1e400` parses to
    # `inf`, sent here as `Infinity`.
    @pytest.mark.parametrize("wall_clock_s", [3_000_000, 10**400, math.inf], ids=["finite", "huge-int", "inf"])
    def test_runs_a_task_whose_wall_clock_is_past_any_wait(self, sup: _Supervisor, wall_clock_s: float) -> None:
        body = "async def run(inputs, ctx):\n    return 1\n"
        frame = {"type": "task_invoke", "run": RUN, "id": "t-long", "skill": "long", "inputs": {}, "body": body}
        sup.send(frame | {"wallClockS": wall_clock_s}, conforming=wall_clock_s != math.inf)
        frames = sup.frames_until_exit()
        results = [(f.get("ok"), f.get("output")) for f in frames if f.get("type") == "task_result"]
        assert results == [(True, 1)], frames
        assert frames[-1] == {"type": "task_exited", "id": "t-long"}

    def test_caps_the_wall_clock_at_the_ceiling(
        self, tmp_path: Path, capfd: pytest.CaptureFixture[str], protocol: ProtocolCheck
    ) -> None:
        sup = _Supervisor(cwd=tmp_path, protocol=protocol, patch="supervisor.MAX_WALL_CLOCK_S = 0.5")
        try:
            body = "import asyncio\nasync def run(inputs, ctx):\n    await asyncio.sleep(30)\n"
            sup.send_task("t-capped", body, {}, wall_clock_s=60)
            results = [f for f in sup.frames_until_exit() if f.get("type") == "task_result"]
            assert [r.get("error") for r in results] == ["wall_clock_exceeded"], results
            assert "wall-clock 0.5s exceeded" in capfd.readouterr().err
        finally:
            sup.close()

    def test_ignores_a_non_object_frame_from_the_task(self, sup: _Supervisor) -> None:
        # One write, so the relay reads the frame after it in the same read.
        body = (
            "import json, sys\n"
            "async def run(inputs, ctx):\n"
            "    call = {'type': 'ctx_call', 'id': 'ctx-1', 'method': 'now', 'args': {}}\n"
            "    sys.stdout.write('[]\\n' + json.dumps(call) + '\\n')\n"
            "    sys.stdout.flush()\n"
            "    return 'done'\n"
        )
        sup.send_task("t-array", body, {})
        frames = sup.frames_until_exit()
        assert [f["id"] for f in frames if f.get("type") == "ctx_call"] == ["ctx-1"], frames
        assert [f.get("output") for f in frames if f.get("type") == "task_result"] == ["done"], frames

    def test_forwards_every_frame_of_a_single_write_with_its_args(self, sup: _Supervisor) -> None:
        sup.send_task("t-batch", _TWO_CTX_CALLS, {})
        calls = [f for f in sup.frames_until_exit() if f.get("type") == "ctx_call"]
        assert calls == [
            {"type": "ctx_call", "taskId": "t-batch", "id": "ctx-1", "method": "now", "args": {"n": 1}},
            {"type": "ctx_call", "taskId": "t-batch", "id": "ctx-2", "method": "now", "args": {"n": 2}},
        ]

    @pytest.mark.parametrize(
        ("body", "error_kind", "error"),
        [
            ("import os\nasync def run(inputs, ctx):\n    os._exit(139)\n", "skill_raised", "child_died: exit=139"),
            (
                "import os, signal\nasync def run(inputs, ctx):\n    os.kill(os.getpid(), signal.SIGTERM)\n",
                "skill_raised",
                "child_died: signal=15",
            ),
            # SIGKILL is what the cgroup's OOM killer sends.
            (
                "import os, signal\nasync def run(inputs, ctx):\n    os.kill(os.getpid(), signal.SIGKILL)\n",
                "memory_exceeded",
                "child_died: signal=9",
            ),
            (
                "import os, signal\nasync def run(inputs, ctx):\n    os.killpg(0, signal.SIGKILL)\n",
                "memory_exceeded",
                "child_died: signal=9",
            ),
        ],
        ids=["exit", "signal", "sigkill", "own-process-group"],
    )
    def test_reports_a_task_process_that_died_without_a_result(
        self, sup: _Supervisor, body: str, error_kind: str, error: str
    ) -> None:
        result = sup.run_task("t-die", body, {})
        assert result == {"type": "task_result", "id": "t-die", "ok": False, "errorKind": error_kind, "error": error}
        assert sup.await_exit("t-die") is not None
        assert sup.run_task("t-after", _ECHO, {})["ok"] is True

    def test_confirms_exit_when_the_task_kills_its_relay(self, sup: _Supervisor) -> None:
        body = (
            "import asyncio, os, signal\n"
            "async def run(inputs, ctx):\n"
            "    os.kill(os.getppid(), signal.SIGKILL)\n"
            "    await asyncio.sleep(30)\n"
        )
        sup.send_task("t-relay", body, {}, wall_clock_s=30)
        frames = sup.frames_until_exit()
        assert {"type": "task_exited", "id": "t-relay"} in frames
        assert [f for f in frames if f.get("type") == "task_result"] == []
        assert sup.run_task("t-after", _ECHO, {})["ok"] is True

    def test_skips_a_stale_ctx_result_ahead_of_the_next_task(self, sup: _Supervisor) -> None:
        sup.run_task("t-1", _ECHO, {})
        assert sup.await_exit("t-1") is not None
        sup.send({"type": "ctx_result", "taskId": "t-1", "id": "ctx-stale", "ok": True, "value": 1})
        assert sup.run_task("t-2", _ECHO, {"n": 2})["output"] == {"echo": {"n": 2}}

    def test_shuts_down_on_eof_leaving_no_process_behind(self, sup: _Supervisor) -> None:
        sup.run_task("t-1", _ECHO, {})
        assert sup.await_exit("t-1") is not None
        # The supervisor forks the next task's relay and task process right
        # after `task_exited`; wait for both.
        idle = _await_descendants(sup.proc.pid, 2)
        sup.close()
        assert sup.proc.returncode == 0
        assert [pid for pid in idle if _alive(pid)] == []

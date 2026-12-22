"""Unit tests for the supervisor's stdlib primitives.

The task-dispatch loop is covered end to end by `test_task_isolation.py`,
which runs the supervisor as a subprocess; these tests pin the building
blocks: pidfd-based wait, SIGKILL+reap, the `/proc` scan, venv activation,
and the task process entry point.
"""

import builtins
import ctypes
import gc
import json
import os
import time
from collections.abc import Callable, Generator
from typing import Any
from unittest.mock import mock_open

import pytest

from cogmo_skills_runtime import supervisor
from cogmo_skills_runtime.supervisor import (
    _activate_skill_venv,
    _Bridge,
    _descendants,
    _kill_and_reap,
    _run_one_task_in_child,
    _skill_venv_path,
    _sweep_descendants,
    _wait_with_timeout,
)

RUN = {"id": "run-1", "key": "key-1"}

# `os.pidfd_open` requires Linux kernel 5.3+ AND a Python build that
# enabled HAVE_PIDFD_OPEN at configure time. The runtime image
# (`python:3.14-slim`) has it; some uv-downloaded `python-build-standalone`
# builds for Python 3.14 do not. Tests that depend on `pidfd_open` skip
# when it's missing — the integration test (Container E2E job) covers the
# pidfd path against the actual runtime python.
_pidfd_required = pytest.mark.skipif(
    not hasattr(os, "pidfd_open"),
    reason="os.pidfd_open unavailable on this build of CPython",
)


def _fork_sleeper(seconds: float) -> int:
    """Fork a child that sleeps then exits cleanly."""
    pid = os.fork()
    if pid == 0:
        time.sleep(seconds)
        os._exit(0)
    return pid


@_pidfd_required
class TestWaitWithTimeout:
    def test_returns_when_child_exits_in_time(self) -> None:
        pid = _fork_sleeper(0.05)
        status = _wait_with_timeout(pid, timeout_s=2.0)
        assert os.WIFEXITED(status)
        assert os.WEXITSTATUS(status) == 0

    def test_raises_timeout_when_child_runs_long(self) -> None:
        pid = _fork_sleeper(2.0)
        try:
            with pytest.raises(TimeoutError):
                _wait_with_timeout(pid, timeout_s=0.05)
        finally:
            # Clean up the long-running child so the test process doesn't
            # leak it when the suite ends.
            _kill_and_reap(pid)

    def test_leaves_no_fd_open(self) -> None:
        # With the collector off, only explicit closes release the pidfd
        # and the selector's epoll fd: every later fork would inherit a
        # leftover one.
        slow = _fork_sleeper(2.0)
        gc.disable()
        try:
            before = sorted(os.listdir("/proc/self/fd"))
            _wait_with_timeout(_fork_sleeper(0.01), timeout_s=2.0)
            with pytest.raises(TimeoutError):
                _wait_with_timeout(slow, timeout_s=0.01)
            assert sorted(os.listdir("/proc/self/fd")) == before
        finally:
            gc.enable()
            _kill_and_reap(slow)


class TestKillAndReap:
    def test_kills_running_child(self) -> None:
        pid = _fork_sleeper(60.0)  # would outlive any test budget
        start = time.monotonic()
        _kill_and_reap(pid)
        elapsed = time.monotonic() - start
        # SIGKILL is fast — should complete in well under SIGKILL_GRACE_S.
        assert elapsed < 2.0

    def test_silent_on_already_dead_child(self) -> None:
        pid = _fork_sleeper(0.01)
        # Wait for natural exit, then ask kill_and_reap to clean up the
        # zombie. Should not raise even though the process is gone.
        time.sleep(0.05)
        _kill_and_reap(pid)

    def test_gives_up_on_a_child_the_kernel_will_not_end(self, monkeypatch: pytest.MonkeyPatch) -> None:
        pid = _fork_sleeper(60.0)
        waitpid = os.waitpid
        blocking: list[int] = []

        def never_exits(target: int, options: int) -> tuple[int, int]:
            if not options & os.WNOHANG:
                blocking.append(target)
            return 0, 0

        with monkeypatch.context() as patched:
            patched.setattr(supervisor, "SIGKILL_GRACE_S", 0.05)
            patched.setattr(os, "waitpid", never_exits)
            _kill_and_reap(pid)
        waitpid(pid, 0)
        assert blocking == []


@_pidfd_required
class TestSweepDescendants:
    def test_kills_a_process_that_took_the_pid_of_an_exited_bridge(self) -> None:
        exited = _fork_sleeper(0)
        pidfd = os.pidfd_open(exited)
        os.waitpid(exited, 0)
        reused = _fork_sleeper(60)
        try:
            assert _sweep_descendants(2, _Bridge(pid=reused, pidfd=pidfd, control=-1)) is True
            with pytest.raises(ProcessLookupError):
                os.kill(reused, 0)
        finally:
            os.close(pidfd)


def _stat_of_a_process_gone_at_open() -> Any:
    raise FileNotFoundError


def _stat_of_a_process_gone_at_read() -> Any:
    handle = mock_open()()
    handle.read.side_effect = ProcessLookupError
    return handle


class TestIpcObjects:
    @pytest.mark.parametrize(
        ("kind", "create"),
        [
            ("shm", lambda libc: libc.shmget(0, 4096, 0o600)),
            ("sem", lambda libc: libc.semget(0, 1, 0o600)),
            ("msg", lambda libc: libc.msgget(0, 0o600)),
        ],
    )
    def test_finds_an_object_by_its_id_and_removes_it(self, kind: str, create: Callable[[ctypes.CDLL], int]) -> None:
        libc = ctypes.CDLL(None, use_errno=True)
        ipc_id = create(libc)
        assert ipc_id >= 0
        assert (kind, ipc_id) in supervisor._ipc_objects()
        assert supervisor._IPC_REMOVERS[kind](libc, ipc_id) == 0
        assert (kind, ipc_id) not in supervisor._ipc_objects()


class TestDescendants:
    @pytest.mark.parametrize(
        "open_stat", [_stat_of_a_process_gone_at_open, _stat_of_a_process_gone_at_read], ids=["at-open", "at-read"]
    )
    def test_a_process_exiting_mid_scan_does_not_end_the_scan(
        self, monkeypatch: pytest.MonkeyPatch, open_stat: Callable[[], Any]
    ) -> None:
        pid = _fork_sleeper(60.0)
        real_listdir, real_open = os.listdir, builtins.open

        def fake_open(path: str, *args: Any, **kwargs: Any) -> Any:
            return open_stat() if path == "/proc/0/stat" else real_open(path, *args, **kwargs)

        try:
            with monkeypatch.context() as m:
                m.setattr(os, "listdir", lambda path: ["0", *real_listdir(path)])
                m.setattr(builtins, "open", fake_open)
                assert pid in _descendants(os.getpid())
        finally:
            _kill_and_reap(pid)


class TestRunOneTaskInChild:
    def test_writes_task_result_for_simple_skill(self, capsys: pytest.CaptureFixture[str]) -> None:
        body = "async def run(inputs, ctx):\n    return {'echo': inputs.get('x', 0) + 1}\n"
        task = {
            "type": "task_invoke",
            "run": RUN,
            "id": "t-echo",
            "skill": "echo",
            "inputs": {"x": 41},
            "body": body,
        }
        _run_one_task_in_child(task)
        captured = capsys.readouterr()
        result = json.loads(captured.out.strip())
        # Subset assertion — every task_result also carries `rusage` from the
        # runner. Shape covered in test_runner.py's TestRusage.
        assert result["type"] == "task_result"
        assert result["id"] == "t-echo"
        assert result["ok"] is True
        assert result["output"] == {"echo": 42}

    def test_writes_task_result_for_skill_with_syntax_error(self, capsys: pytest.CaptureFixture[str]) -> None:
        task = {
            "type": "task_invoke",
            "run": RUN,
            "id": "t-bad",
            "skill": "bad",
            "inputs": {},
            "body": "def bad(:\n",  # unbalanced paren — fails at compile time
        }
        _run_one_task_in_child(task)
        captured = capsys.readouterr()
        result = json.loads(captured.out.strip())
        assert result["type"] == "task_result"
        assert result["id"] == "t-bad"
        assert result["ok"] is False
        assert result["errorKind"] == "load_failed"
        assert "SyntaxError" in result["error"]

    def test_writes_task_result_when_skill_raises(self, capsys: pytest.CaptureFixture[str]) -> None:
        task = {
            "type": "task_invoke",
            "run": RUN,
            "id": "t-raise",
            "skill": "raise",
            "inputs": {},
            "body": "async def run(inputs, ctx):\n    raise ValueError('boom')\n",
        }
        _run_one_task_in_child(task)
        captured = capsys.readouterr()
        result = json.loads(captured.out.strip())
        assert result["ok"] is False
        assert result["errorKind"] == "skill_raised"
        assert "ValueError" in result["error"]
        assert "boom" in result["error"]

    def test_rejects_skill_without_async_run(self, capsys: pytest.CaptureFixture[str]) -> None:
        task = {
            "type": "task_invoke",
            "run": RUN,
            "id": "t-no-run",
            "skill": "missing",
            "inputs": {},
            "body": "def not_run(inputs, ctx):\n    return None\n",
        }
        _run_one_task_in_child(task)
        captured = capsys.readouterr()
        result = json.loads(captured.out.strip())
        assert result["ok"] is False
        assert result["errorKind"] == "load_failed"
        assert "async def run" in result["error"]

    def test_hands_the_task_run_to_ctx_run(self, capsys: pytest.CaptureFixture[str]) -> None:
        task = {
            "type": "task_invoke",
            "run": {"id": "run-7", "key": "skill-tool:abc"},
            "id": "t-run",
            "skill": "run",
            "inputs": {},
            "body": "async def run(inputs, ctx):\n    return ctx.run()\n",
        }
        _run_one_task_in_child(task)
        result = json.loads(capsys.readouterr().out.strip())
        assert result["output"] == {"id": "run-7", "key": "skill-tool:abc"}

    @pytest.mark.parametrize("run", [None, {"id": "run-7"}, {"id": "", "key": "k"}, "run-7"])
    def test_fails_a_task_with_no_run_as_runtime_unavailable(
        self, run: object, capsys: pytest.CaptureFixture[str]
    ) -> None:
        task = {
            "type": "task_invoke",
            "id": "t-no-run-info",
            "skill": "echo",
            "inputs": {},
            "body": "async def run(inputs, ctx):\n    return 1\n",
            **({} if run is None else {"run": run}),
        }
        _run_one_task_in_child(task)
        result = json.loads(capsys.readouterr().out.strip())
        assert result["ok"] is False
        assert result["errorKind"] == "runtime_unavailable"
        assert result["error"] == "task_invoke carries no run id and key"

    def test_reports_a_skill_that_exits_as_skill_raised(self, capsys: pytest.CaptureFixture[str]) -> None:
        task = {
            "type": "task_invoke",
            "run": RUN,
            "id": "t-exit",
            "skill": "exit",
            "inputs": {},
            "body": "import sys\nasync def run(inputs, ctx):\n    sys.exit(3)\n",
        }
        _run_one_task_in_child(task)
        result = json.loads(capsys.readouterr().out.strip())
        assert result["errorKind"] == "skill_raised"
        assert result["error"] == "supervisor_child_aborted: SystemExit: 3"


class TestActivateSkillVenv:
    """Pin the activation contract: site-packages prepended to
    sys.path, VIRTUAL_ENV + PATH set. Tests run in the test process
    itself (not in a forked child), so we snapshot + restore env state
    around each case.
    """

    @pytest.fixture(autouse=True)
    def restore_env(self) -> Generator[None]:
        import sys

        saved_path = list(sys.path)
        saved_env = dict(os.environ)
        yield
        sys.path[:] = saved_path
        os.environ.clear()
        os.environ.update(saved_env)

    # Fixed sha256-hex used across the activation tests; matches the
    # protocol's `lockfileHash` shape so the supervisor's path
    # computation runs against a real-looking input.
    _HASH = "a" * 64

    @pytest.fixture(autouse=True)
    def _redirect_skill_venvs_root(self, tmp_path: object, monkeypatch: pytest.MonkeyPatch) -> None:
        """Point `SKILL_VENVS_ROOT` at the per-test tmpdir so the
        supervisor's `_skill_venv_path` computes a path under our
        control. Production wiring uses `/skill-venvs/`, which tests
        can't write to."""
        monkeypatch.setattr(supervisor, "SKILL_VENVS_ROOT", os.fspath(tmp_path))  # type: ignore[arg-type]

    def _build_fake_venv(self, tmp_path: object) -> str:
        """Build a fake venv at the path `_skill_venv_path(_HASH)` resolves
        to under the redirected root. Mirrors the populate script's
        layout so `_activate_skill_venv(_HASH)` finds it."""
        import sys

        venv = _skill_venv_path(self._HASH)
        site_packages = os.path.join(
            venv, "lib", f"python{sys.version_info.major}.{sys.version_info.minor}", "site-packages"
        )
        os.makedirs(site_packages)
        os.makedirs(os.path.join(venv, "bin"))
        return venv

    def test_skill_venv_path_includes_python_abi(self) -> None:
        """Image bumps that change Python minor must route to a fresh
        venv. The path embeds `py<major>.<minor>` so the populate
        script and supervisor (same image, same `sys.version_info`)
        construct the same path."""
        import sys

        venv = _skill_venv_path(self._HASH)
        expected_suffix = f"-py{sys.version_info.major}.{sys.version_info.minor}"
        assert venv.endswith(self._HASH + expected_suffix)

    @pytest.mark.parametrize(
        "bad",
        [
            "..",
            "../etc/passwd",
            "/absolute/path",
            "a" * 63,
            "A" * 64,
            "g" * 64,
            "",
        ],
    )
    def test_skill_venv_path_rejects_non_sha256(self, bad: str) -> None:
        """`os.path.join` doesn't normalise `..`, so a malformed
        lockfile_hash on the wire could otherwise escape
        `SKILL_VENVS_ROOT`. The supervisor refuses anything that isn't
        a sha256-hex string."""
        with pytest.raises(RuntimeError, match="lockfile_hash must be sha256 hex"):
            _skill_venv_path(bad)

    def test_prepends_site_packages_to_sys_path(self, tmp_path: object) -> None:
        import sys

        venv = self._build_fake_venv(tmp_path)
        _activate_skill_venv(self._HASH)
        expected = os.path.join(
            venv, "lib", f"python{sys.version_info.major}.{sys.version_info.minor}", "site-packages"
        )
        assert sys.path[0] == expected

    def test_sets_virtual_env_and_prepends_bin_to_path(self, tmp_path: object) -> None:
        venv = self._build_fake_venv(tmp_path)
        os.environ["PATH"] = "/usr/bin:/bin"
        _activate_skill_venv(self._HASH)
        assert os.environ["VIRTUAL_ENV"] == venv
        assert os.environ["PATH"].startswith(f"{venv}/bin:")
        assert "/usr/bin:/bin" in os.environ["PATH"]

    def test_handles_empty_existing_path(self, tmp_path: object) -> None:
        venv = self._build_fake_venv(tmp_path)
        os.environ.pop("PATH", None)
        _activate_skill_venv(self._HASH)
        assert os.environ["PATH"] == os.path.join(venv, "bin")

    def test_raises_when_site_packages_is_missing(self) -> None:
        """Regression for the ABI-mismatch wedge: when an image upgrade
        changes Python minor, the old `<hash>-py3.14/` dir stays but
        the new supervisor's `_skill_venv_path(<hash>)` resolves to
        `<hash>-py3.15/` which doesn't exist. Activate should raise a
        meaningful error instead of silently working with the wrong
        layout."""
        # No `_build_fake_venv` -> the resolved path doesn't exist.
        with pytest.raises(RuntimeError, match="has no site-packages"):
            _activate_skill_venv(self._HASH)

    def test_run_one_task_in_child_activates_when_lockfile_hash_present(
        self, tmp_path: object, capsys: pytest.CaptureFixture[str]
    ) -> None:
        """Drop a stub module into the fake venv's site-packages, then
        run a skill body that imports it. Without activation, the
        import would fail; with activation, the task_result is
        ok=true.
        """
        import sys

        venv = self._build_fake_venv(tmp_path)
        site_packages = os.path.join(
            venv, "lib", f"python{sys.version_info.major}.{sys.version_info.minor}", "site-packages"
        )
        with open(os.path.join(site_packages, "skillvenv_marker.py"), "w") as f:
            f.write("ANSWER = 42\n")
        body = (
            "async def run(inputs, ctx):\n    import skillvenv_marker\n    return {'answer': skillvenv_marker.ANSWER}\n"
        )
        task = {
            "type": "task_invoke",
            "run": RUN,
            "id": "t-venv",
            "skill": "venv-import",
            "inputs": {},
            "body": body,
            "lockfileHash": self._HASH,
        }
        _run_one_task_in_child(task)
        captured = capsys.readouterr()
        result = json.loads(captured.out.strip())
        assert result["ok"] is True, result
        assert result["output"] == {"answer": 42}

    def test_run_one_task_in_child_reports_a_missing_venv_as_dependency_unavailable(
        self, capsys: pytest.CaptureFixture[str]
    ) -> None:
        task = {
            "type": "task_invoke",
            "run": RUN,
            "id": "t-no-venv",
            "skill": "venv-missing",
            "inputs": {},
            "body": "async def run(inputs, ctx):\n    return None\n",
            "lockfileHash": self._HASH,
        }
        _run_one_task_in_child(task)
        result = json.loads(capsys.readouterr().out.strip())
        assert result["ok"] is False
        assert result["errorKind"] == "dependency_unavailable"
        assert "has no site-packages" in result["error"]


class TestSupervisorImportSafety:
    """Importing the supervisor module shouldn't have side effects.

    The TS host runs the supervisor via `python3 -I -u -m
    cogmo_skills_runtime`, which executes `__main__.py`'s
    `main()` only when invoked. Tests + lint passes import the
    package; importing must not start the dispatch loop, fork, or
    write to stdout.
    """

    def test_import_does_nothing(self, capsys: pytest.CaptureFixture[str]) -> None:
        import cogmo_skills_runtime  # noqa: F401
        from cogmo_skills_runtime import supervisor  # noqa: F401

        captured = capsys.readouterr()
        assert captured.out == ""
        assert captured.err == ""

    def test_main_is_callable_without_running(self) -> None:
        from cogmo_skills_runtime.supervisor import main

        assert callable(main)
        # We don't actually call it — that would block on stdin forever.
        # test_task_isolation.py runs the full loop in a subprocess.

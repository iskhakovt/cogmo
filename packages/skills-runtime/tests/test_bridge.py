"""The egress bridge as a process of its own, over real sockets.

What it does under a supervisor is in `test_task_isolation.py`.
"""

import os
import re
import socket
import struct
import subprocess
import sys
import threading
import time
from collections.abc import Generator

import pytest

from cogmo_skills_runtime.bridge import EGRESS_BRIDGE_PORT, READY

from .egress_upstream import Upstream, free_port, read_to_eof


def _connect(port: int) -> socket.socket:
    return socket.create_connection(("127.0.0.1", port), timeout=5)


def _await_listening(port: int) -> None:
    """Wait for a listener without connecting, which would take one of the bridge's connections."""
    # A row of /proc/net/tcp: index, local address, remote address, state (0A is LISTEN).
    listening = re.compile(rf"^\s*\d+: [0-9A-F]{{8}}:{port:04X} \S+ 0A ", re.MULTILINE)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        with open("/proc/net/tcp") as f:
            if listening.search(f.read()):
                return
        time.sleep(0.02)
    raise AssertionError(f"nothing listens on {port}")


class _Bridge:
    """The bridge on a free port, piping to `upstream`, with a cap of 2 and a short linger."""

    def __init__(self, upstream: Upstream) -> None:
        self.port = free_port()
        self.proc = subprocess.Popen(
            [
                sys.executable,
                "-I",
                "-c",
                "from cogmo_skills_runtime import bridge\n"
                f"bridge.EGRESS_SOCKET = {upstream.path!r}\n"
                f"bridge.EGRESS_BRIDGE_PORT = {self.port}\n"
                "bridge.MAX_CONNECTIONS = 2\n"
                "bridge.LINGER_S = 0.3\n"
                "bridge.main()\n",
            ],
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
        )
        _await_listening(self.port)

    def connect(self) -> socket.socket:
        return _connect(self.port)

    def stop(self) -> bytes:
        """Kill it and return all it printed."""
        self.proc.kill()
        return self.proc.communicate(timeout=5)[0]


@pytest.fixture
def upstream() -> Generator[Upstream]:
    with Upstream() as listening:
        yield listening


@pytest.fixture
def bridge(upstream: Upstream) -> Generator[_Bridge]:
    started = _Bridge(upstream)
    yield started
    started.stop()


def test_pipes_bytes_both_ways_and_prints_none(bridge: _Bridge, upstream: Upstream) -> None:
    up, down = os.urandom(3 << 20), os.urandom(3 << 20)
    with bridge.connect() as client, upstream.accept() as proxy:
        senders = [
            threading.Thread(target=lambda: (client.sendall(up), client.shutdown(socket.SHUT_WR))),
            threading.Thread(target=lambda: (proxy.sendall(down), proxy.shutdown(socket.SHUT_WR))),
        ]
        received: dict[str, bytes] = {}
        readers = [
            threading.Thread(target=lambda: received.update(up=read_to_eof(proxy))),
            threading.Thread(target=lambda: received.update(down=read_to_eof(client))),
        ]
        for thread in senders + readers:
            thread.start()
        for thread in senders + readers:
            thread.join(timeout=10)
    assert received.get("up") == up
    assert received.get("down") == down
    # Only that it listens.
    assert bridge.stop() == READY


def test_a_client_that_half_closes_still_gets_the_whole_response(bridge: _Bridge, upstream: Upstream) -> None:
    with bridge.connect() as client, upstream.accept() as proxy:
        client.sendall(b"request")
        client.shutdown(socket.SHUT_WR)
        assert read_to_eof(proxy) == b"request"
        time.sleep(0.5)  # past the linger, which starts only when the proxy's side ends
        proxy.sendall(b"response")
        proxy.close()
        assert read_to_eof(client) == b"response"


def test_an_answer_given_before_the_request_was_read_reaches_the_client(bridge: _Bridge, upstream: Upstream) -> None:
    with bridge.connect() as client, upstream.accept() as proxy:
        client.settimeout(0.2)
        with pytest.raises(TimeoutError):
            while True:
                client.send(b"x" * 65536)  # until every buffer on the way is full
        proxy.sendall(b"refused")
        proxy.close()
        client.settimeout(5)
        client.sendall(b"x" * (1 << 20))
        assert read_to_eof(client) == b"refused"


def test_the_proxy_closing_ends_a_client_that_stays(bridge: _Bridge, upstream: Upstream) -> None:
    with bridge.connect() as client:
        upstream.accept().close()
        assert client.recv(1) == b""
        deadline = time.monotonic() + 5
        with pytest.raises(ConnectionError):
            while time.monotonic() < deadline:
                client.send(b"x")
                time.sleep(0.05)


def test_a_client_that_resets_ends_the_proxys_side(bridge: _Bridge, upstream: Upstream) -> None:
    client = bridge.connect()
    with upstream.accept() as proxy:
        client.setsockopt(socket.SOL_SOCKET, socket.SO_LINGER, struct.pack("ii", 1, 0))
        client.close()
        assert proxy.recv(1) == b""
        with pytest.raises(BrokenPipeError):
            for _ in range(50):
                proxy.send(b"x")
                time.sleep(0.02)


def test_closes_a_connection_past_the_cap_until_one_ends(bridge: _Bridge, upstream: Upstream) -> None:
    with bridge.connect(), bridge.connect() as second:
        with upstream.accept() as first_proxy, upstream.accept() as second_proxy:
            with bridge.connect() as third:
                assert third.recv(1) == b""
            with pytest.raises(TimeoutError):
                upstream.accept_within(0.2)
            second.close()
            for proxy in (first_proxy, second_proxy):
                proxy.close()
        deadline = time.monotonic() + 5
        served = b""
        while served != b"y" and time.monotonic() < deadline:
            with bridge.connect() as later:
                try:
                    with upstream.accept_within(0.2) as proxy:
                        proxy.sendall(b"y")
                        served = later.recv(1)
                except TimeoutError:
                    continue
        assert served == b"y"


def test_stops_reading_a_client_whose_proxy_does_not_read(bridge: _Bridge, upstream: Upstream) -> None:
    offered = 64 << 20
    with bridge.connect() as client, upstream.accept():
        client.settimeout(1)
        sent = 0
        with pytest.raises(TimeoutError):
            while sent < offered:
                sent += client.send(b"x" * 65536)
        assert sent < offered // 2


def test_closes_the_client_and_lives_on_with_no_proxy_behind_the_socket(bridge: _Bridge, upstream: Upstream) -> None:
    upstream.stop_listening()
    for _ in range(3):
        with bridge.connect() as client:
            assert client.recv(1) == b""
    assert bridge.proc.poll() is None


def test_listens_on_127_0_0_1_alone(bridge: _Bridge) -> None:
    with pytest.raises(ConnectionRefusedError):
        socket.create_connection(("127.0.0.2", bridge.port), timeout=5)


@pytest.mark.skipif(os.geteuid() == 0, reason="root holds CAP_SYS_PTRACE, which bypasses dumpability")
def test_its_descriptors_are_closed_to_its_own_uid(bridge: _Bridge) -> None:
    with pytest.raises(PermissionError):
        os.listdir(f"/proc/{bridge.proc.pid}/fd")


def test_run_as_a_module_it_says_once_it_listens_on_the_fixed_port() -> None:
    proc = subprocess.Popen(
        [sys.executable, "-I", "-m", "cogmo_skills_runtime.bridge"], stdout=subprocess.PIPE, stderr=subprocess.PIPE
    )
    try:
        assert proc.stdout is not None
        assert proc.stdout.read(1) == READY
        # No session socket is mounted here, so it closes what it accepts.
        with _connect(EGRESS_BRIDGE_PORT) as client:
            assert client.recv(1) == b""
        assert proc.poll() is None
    finally:
        proc.kill()
        assert proc.communicate(timeout=5)[1] == b""

"""A stand-in for the egress proxy's end of the session socket, for the bridge's tests."""

import socket
import tempfile
from pathlib import Path
from types import TracebackType
from typing import Self


class Upstream:
    """Listens on a Unix socket; a test accepts and drives each connection itself."""

    def __init__(self) -> None:
        # Not `tmp_path`, whose length can pass what a socket address holds.
        self._dir = tempfile.TemporaryDirectory(prefix="egress-")
        self.path = str(Path(self._dir.name) / "egress.sock")
        self._listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self._listener.bind(self.path)
        self._listener.listen()

    def accept(self) -> socket.socket:
        return self.accept_within(5)

    def accept_within(self, timeout: float) -> socket.socket:
        self._listener.settimeout(timeout)
        connection, _ = self._listener.accept()
        connection.settimeout(5)
        return connection

    def stop_listening(self) -> None:
        """Refuse connections from here on, leaving the socket file."""
        self._listener.close()

    def __enter__(self) -> Self:
        return self

    def __exit__(self, kind: type[BaseException] | None, error: BaseException | None, tb: TracebackType | None) -> None:
        self._listener.close()
        self._dir.cleanup()


def free_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return probe.getsockname()[1]


def read_to_eof(connection: socket.socket) -> bytes:
    chunks: list[bytes] = []
    while chunk := connection.recv(1 << 16):
        chunks.append(chunk)
    return b"".join(chunks)

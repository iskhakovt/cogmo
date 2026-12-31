"""The egress bridge: a loopback port piped to the session's egress socket.

A session with no network reaches the egress proxy through the Unix socket
mounted at `EGRESS_SOCKET`; HTTP clients want a TCP port. The bridge listens
on `EGRESS_BRIDGE_PORT` and pipes each connection to the socket. It parses
nothing and logs no bytes. See design/skills-egress.md -> "Session socket".

In a worker the supervisor forks it (`run_forked`) and drives it over a
socketpair: the bridge writes `READY` once it listens. After each task the
supervisor writes one byte; the bridge drops every connection and its
listener, which also discards connections the kernel still queued, listens
again and writes `READY`. The supervisor's end closing ends the bridge.

A session without a supervisor runs `python3 -I -m cogmo_skills_runtime.bridge`
as its first exec, which writes `READY` to stdout once it listens. The host runs
nothing else in the session before that byte (`egress-bridge.ts`).
"""

import asyncio
import os
import socket

from cogmo_skills_runtime.prctl import PR_SET_DUMPABLE, prctl

EGRESS_SOCKET = "/run/cogmo/egress.sock"
# `EGRESS_BRIDGE_PORT` in `apps/server/src/skills/protocol.ts`, held equal by
# `protocol.test.ts`. Below the kernel's ephemeral range, so no outgoing
# connection is ever assigned it.
EGRESS_BRIDGE_PORT = 3128

# Above the proxy's own cap per credential, so a task that opens too many
# connections gets the proxy's answer before it meets this one.
MAX_CONNECTIONS = 64
# How long a client may keep its side open once the proxy's side has ended.
LINGER_S = 5.0
# All a connection buffers per direction: a chunk is read once the last is written.
_CHUNK = 1 << 16

READY = b"\x01"


def _listen() -> socket.socket:
    listener = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    # Connections in TIME_WAIT don't hold up a rebind. Unlike SO_REUSEPORT, it
    # lets no other socket bind the port while this one listens.
    listener.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    listener.bind(("127.0.0.1", EGRESS_BRIDGE_PORT))
    listener.listen(MAX_CONNECTIONS)
    listener.setblocking(False)
    return listener


async def _forward_request(client: socket.socket, upstream: socket.socket) -> None:
    """Client to proxy, passing the client's half-close on."""
    loop = asyncio.get_running_loop()
    open_upstream = True
    while chunk := await loop.sock_recv(client, _CHUNK):
        # A proxy that answered early and closed takes no more. The rest is
        # read and dropped: closing on unread data resets the connection,
        # which could cost the client the answer.
        if open_upstream:
            try:
                await loop.sock_sendall(upstream, chunk)
            except OSError:
                open_upstream = False
    if open_upstream:
        upstream.shutdown(socket.SHUT_WR)


async def _forward_response(upstream: socket.socket, client: socket.socket) -> None:
    """Proxy to client, until the proxy's side ends."""
    loop = asyncio.get_running_loop()
    while True:
        try:
            chunk = await loop.sock_recv(upstream, _CHUNK)
        except OSError:
            break  # a peer that closed on unread data, after all it sent was read
        if not chunk:
            break
        await loop.sock_sendall(client, chunk)
    client.shutdown(socket.SHUT_WR)


async def _pipe(client: socket.socket) -> None:
    """Serve one connection. Both sockets are closed when it returns, however it ends."""
    with client:
        try:
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as upstream:
                upstream.setblocking(False)
                client.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
                await asyncio.get_running_loop().sock_connect(upstream, EGRESS_SOCKET)
                async with asyncio.TaskGroup() as group:
                    request = group.create_task(_forward_request(client, upstream))
                    await _forward_response(upstream, client)
                    async with asyncio.timeout(LINGER_S):
                        await request
        except* OSError:
            pass  # the client reset, no proxy behind the socket, or the linger's timeout


async def _accept(listener: socket.socket) -> None:
    """Serve connections until cancelled, which ends every one of them."""
    loop = asyncio.get_running_loop()
    connections: set[asyncio.Task[None]] = set()
    async with asyncio.TaskGroup() as group:
        while True:
            client, _ = await loop.sock_accept(listener)
            if len(connections) >= MAX_CONNECTIONS:
                client.close()
                continue
            # Started eagerly, so a cancel always finds the socket owned by its `with`.
            task = group.create_task(_pipe(client), eager_start=True)
            connections.add(task)
            task.add_done_callback(connections.discard)


async def _serve(listener: socket.socket, control: socket.socket) -> None:
    """Serve under a supervisor, starting afresh each time it asks, until it is gone."""
    loop = asyncio.get_running_loop()
    while True:
        control.send(READY)
        with listener:
            accepting = asyncio.create_task(_accept(listener))
            asked = asyncio.create_task(loop.sock_recv(control, 1))
            await asyncio.wait({accepting, asked}, return_when=asyncio.FIRST_COMPLETED)
            if accepting.done():
                accepting.result()  # raises: a bridge that can't accept ends
            accepting.cancel()
            await asyncio.wait({accepting})
            if not asked.result():
                return
        listener = _listen()


def run_forked(control_fd: int) -> None:
    """Body of the process the supervisor forks. Returns once the supervisor is gone."""
    prctl(PR_SET_DUMPABLE, 0)
    # Of what the supervisor holds only the control socket stays, the host
    # channel least of all: held here, it would outlive a dead supervisor.
    os.dup2(control_fd, 3)
    os.closerange(4, os.sysconf("SC_OPEN_MAX"))
    # stderr goes last, so a failure to listen is still reported.
    listener = _listen()
    null = os.open(os.devnull, os.O_RDWR)
    for fd in (0, 1, 2):
        os.dup2(null, fd)
    os.close(null)
    with socket.socket(fileno=3) as control:
        control.setblocking(False)
        asyncio.run(_serve(listener, control))


def main() -> None:
    prctl(PR_SET_DUMPABLE, 0)
    with _listen() as listener:
        os.write(1, READY)
        asyncio.run(_accept(listener))


if __name__ == "__main__":
    main()

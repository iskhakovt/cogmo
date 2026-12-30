# Skill secrets and egress

How a skill gets a secret, where its traffic may go, and the proxy that enforces both. Skill code is written by a model, so it is assumed to try to exfiltrate: reading a secret is half of that, and a route off the machine is the other half.

| Piece | What | State |
|-|-|-|
| Declared egress | A `network:` block names the hosts a skill may reach; without one `ctx.http` refuses every destination | `[confirmed]`, always on. Where the proxy is off, a container-tier skill's own sockets bypass it |
| Egress proxy | The one route out for both tiers: per-run credentials, the allowlist, pinning to the checked address, audit | `[confirmed]`, on where `COGMO_SKILLS_EGRESS_DIR` is set |
| Bound secrets | The skill holds a placeholder; the proxy writes the value into the one place its binding names | `[confirmed]`, on with the proxy |
| OAuth refresh | The proxy trades a refresh token for an access token | `[proposed]` |
| Verify and reviewer sessions of a draft | Credential classes of their own | `[proposed]` |

**Why a proxy.** `ctx.http` binds only the traffic that chooses it, and the container tier has raw sockets. A placeholder alone protects the secret and leaves the allowlist unenforced. One proxy, the only route out, does both and audits every request.

## Secrets: pull model `[confirmed]`

1. `SKILL.md` lists the secrets a skill may read, by their names in the store. `cogmo secrets set skill:<key>` stores one of the skill's own ([infrastructure.md → Replacing a secret](infrastructure.md#replacing-a-secret-confirmed)). The prefix is a namespace, **not an access boundary**: a manifest can name any key, a provider's included, except the egress CA's and a private tool server's. The names are in the deploy's `classifier_log`. Deploying doesn't check that a listed secret is stored: a raw one is refused `secret_not_found` at `get`, a bound one at its substitution.
2. `ctx.secrets.get(name)` checks the manifest and returns the value from the encrypted row, or, for a bound secret where the proxy is on, a placeholder whose value is read when a request is sent. The access is recorded by name in `skill_context_calls`; a failed write of that row is only logged, so a value can be handed over with no record. The proxy's audit fails closed instead. After a rotation the next `get` returns the new value; a placeholder stays the same for the run, and the next request the proxy substitutes it in carries the new value.
3. A secret that a [private tool server](integrations/mcp.md#private-servers-confirmed) uses is refused, declared or not.

**What the host guarantees:** it puts no secret in a worker's or a task's environment, writes none of its own accord to a run's stored inputs or output or to a log, and hands one to the worker only as the reply to the skill's own `get`.

**What it does not:** a skill holding a raw secret has the plaintext. It can return it, log it, write it to memory or a file, or send it to any allowed host, and nothing checks the value.

## Declared egress `[confirmed]`

An entry in `network.allow` is a hostname, or `*.` and a zone, which admits any host under the zone and not the apex. A lone `*` doesn't parse. An entry may end in `:port`, and then admits that port alone. Without one it admits ports 80 and 443 through the proxy, and every port where the host performs `ctx.http` itself; register takes the second reading, so a literal URL on another port of a bare host registers and is refused at run time (`destinationAllowed`, `http-destination.ts`).

Matching runs on the hostname before resolution, so an unnamed destination never becomes a DNS query. The address guard (`isBlockedAddress`) then refuses a named host that resolves to a non-public address.

**Residual:** on a host many tenants share (`api.github.com`, `hooks.slack.com`, `*.googleapis.com`), an attacker chooses an account or a path on an allowed host. Name hosts exactly where a zone is shared. A path-prefix allowlist is p3.

## Egress proxy

A forward proxy that `cogmo serve` runs in a child process (`src/skills/egress/`), on [mockttp](https://github.com/httptoolkit/mockttp). It runs where `COGMO_SKILLS_EGRESS_DIR` names a directory. Unset, `ctx.http` performs its requests itself, and container-tier workers and the sessions that install dependencies have the bridge network.

### One path

- **A container-tier session has no network.** Every skills session but the reaper's is created through `confinedSandbox` (`confined-sandbox.ts`), which refuses one that has a network, a Docker socket or no `egressSocket`. With `NetworkMode: none` its only interface is loopback and it resolves no names. That is the enforcement: `HTTP_PROXY` and `HTTPS_PROXY` are set for convenience, and unsetting them bypasses nothing. A session whose socket or CA bundle can't be had is not created. The reaper's session runs no skill code and gets no network and no socket.
- Its one route is its own [session socket](#session-socket). A bridge on loopback port 3128 pipes to the socket, and an acceptor in Cogmo pipes to the gate. Neither parses what it pipes.
- **`ctx.http` is a client of the same listener**, for both tiers, so the policy and the audit have one implementation. It keeps its own per-call rules: the response shape, the 5 MiB cap, the timeout, no redirects. Its request is kept out of telemetry, since a span would hold the path. Every reply the proxy makes itself carries `x-cogmo-egress` with the reason, which `ctx.http` maps to a `CtxErrorKind`; an upstream's own `x-cogmo-egress` is removed, so the header is always the proxy's word.
- `runner.container.integration.test.ts` pins the path from inside a worker, with the proxy variables unset: no interface but loopback, no route, no resolution, no external connection, no Docker socket, and the bridge port answering `407` without a credential.
- Other protocols than HTTP have no route: a skill that needs raw TCP fails ([skills.md → Decisions](skills.md#decisions)).

**Turning it on.** The directory is Cogmo's user's alone: created `0700`, or an existing real directory with that owner and mode. `cogmo serve` and the CLI both check, since a client that connected through a directory others can write could reach someone else's socket; a failed check fails the boot. Once set, an absent or stopped proxy fails every call: there is no fallback. **Residual:** a program running as Cogmo's own user can replace the socket and then receives what skills send. `cogmo skills egress-check` reports what each enabled container-tier skill would lose; it reads code statically, so it misses a host built at run time and what a dependency does.

**Binding.** The holder binds a name of its own in the directory and renames it to `proxy.sock`. A bind fails over the file a crash left, and a rename doesn't; a server that closes late unlinks its own name and leaves its successor's.

### The gate

mockttp answers a `CONNECT` and mints a certificate before any rule runs, and caps no connections. So Cogmo owns the listening socket and hands mockttp only what it admits:

- A `CONNECT` or a plain request needs an admitted credential, and a `CONNECT` also a host and port on that credential's allowlist. An unauthenticated client gets `407` before any TLS handshake and before its body is read.
- Connections are capped at 16 per credential (`429`, `over_limit`) and in total. uv is held to 8 to stay under it, and the acceptor's and the bridge's caps sit above it, so a task meets the proxy's `429` first. One without a credential is dropped after a deadline.
- mockttp's own listener, which binds every interface, is closed before the gate opens.
- A connection carries one request. A request inside a tunnel that carries a credential of its own is refused, so no credential reaches an upstream. An upgrade is refused `not_http`; TLS outside a tunnel is closed, and so is cleartext HTTP/2, explicitly: mockttp's `http2: false` only stops TLS from offering it.
- A response an upstream ends by closing goes out chunked, since a Unix socket has no reset and a response cut short would read as whole. **Residual:** it does for an HTTP/1.0 client.

mockttp has no hook for this, so the gate reaches its server objects by name and refuses to start when one has moved. The dependency is pinned exactly for that reason, and the integration test runs on every bump. **Residual:** an admitted client's SNI can name any host for its certificate, bounded by a cache of 1,000.

### Per-run identity

No credential, no egress.

- A credential is `<class>.<subject fields>.<mac>`: an HMAC-SHA256 under a key derived from the master key (purpose `skill-egress`). Nothing stores it. Every subject is a row, and **admission is never cached**: each request reads its subject, by the database's clock, so a transition committed by any process refuses the next request. Only the allowlist and bindings are cached, by skill and commit, which never change.
- The task process puts it in its own environment, from `task_invoke.env`, before the skill loads; it is never in the container's environment or on a command line. A task can read its own credential, which is bounded: it opens only its own run's allowlist, while that run is in flight.
- A request in flight when a run ends carries no further secret, and ends with its client socket, or at the class timeout at the latest.
- **Masking** (`egressMask`). The host masks a credential's exact values, and a cut-off part of one, in everything a task or a register returns, stores or logs, since an HTTP client's error can quote its proxy URL. A `ctx.files` path or prefix that holds one is refused, since two masked paths could name one file. Percent-encoded forms count. A cut credential is recognised at the start of a text by 16 or more characters of its end, Base64 padding not counted, and at the end of a text once the cut lies past its fixed prefix. **Residual:** one the skill rewrites (reversed, in two parts), one shortened in the middle, and another run's are not masked.

### Credential classes

| Class | Subject | Admitted while | Allowlist | Limits |
|-|-|-|-|-|
| `run` | the run | the run is `dispatched`, until `deadline_at` | the skill's `network.allow` at the run's commit | 5 MiB + 64 KiB a response, 130 s a connection; 64 MiB for a container-tier run, whose `ctx.http` keeps its own 5 MiB |
| `populate` | the run | the run is `started`, for 15 min | `pypi.org`, `files.pythonhosted.org` on 443 | 512 MiB a response, 10 min |
| `verify_install` | a register session and phase | its row is at `register_install`, before `expires_at` | as `populate` | as `populate` |
| `verify_code` | a register session and phase | its row is at `register_code`, before `expires_at` | the manifest's hosts, **answered in shadow and never forwarded** | — |

`[proposed]` In a draft, the verify classes name the attempt, its phase and its generation, and `review` names a reviewer's session, whose allowlist is its model's API hosts ([skills-authoring.md](skills-authoring.md)).

### Register phases

The verify credentials of a register (a draft's included), a coding task's dry run and an approve name a `skill_register_sessions` row, which exists only where the proxy is on and there is a sandbox.

```
insert ──▶ register_install ──schema import due──▶ register_code
                  │                                      │
                  └─────────────checks end───────────────┴──▶ done
```

| Transition | By | Writes |
|-|-|-|
| insert → `register_install` | register and its dry run, before the lockfile compile; an approve of a skill with dependencies | `expires_at` 12 min on |
| `register_install` → `register_code` | register, before the schema import, **so no skill code runs while the install credential is admitted**. An approve skips it | `expires_at` 15 min on |
| → `done` | the end of the checks, before the deploy transaction | |

`expires_at` bounds a phase whose process died. It leaves a few minutes beyond the phase's longest work, so it never ends live work except on a slow image pull.

**A refusal the proxy caused is no verdict on the tip.** Register asks before its first session, and again after a refusal, whether the proxy answers, whether the CA and the serving process are those it began under, and whether its row is still admitted. If not, the rejection is `registrar_unavailable` (`index`), which pauses.

| Failure mode | What happens |
|-|-|
| Register's process dies, or its `done` write fails | the credential is admitted until `expires_at`; a dead process's sessions have no route anyway |
| The move to `register_code` matches no row or fails | no skill code runs; register refuses as `registrar_unavailable`, or throws the database's error |
| The proxy goes down or its CA rotates between checks | the refusal pauses. **Residual:** so does a finding with another cause met meanwhile |
| The proxy's child restarts in the same process and is back before the check after a refusal | **Residual:** nothing durable tells it, so the refusal stands, and the author registers again |

### Per request

In order:

1. No valid credential: `407 credential_missing`. A valid one not admitted: `credential_revoked`.
2. A scheme other than `http` or `https` is refused.
3. A body past the 5 MiB request cap: `413 too_large`, never forwarded truncated. **Residual:** an empty chunked body is refused with it.
4. The URL and the `Host` header must name one host and port, else `host_not_allowed`. A relative URL inside a tunnel takes the tunnel's destination; an absolute one names its own, which the allowlist judges by itself. The policy returns the URL it checked, so mockttp connects to that and no other.
5. A host or port off the allowlist: `host_not_allowed`, before resolution.
6. A `verify_code` request is recorded `shadowed` and answered in shadow. So is a [write request](skills-deploy.md#write-requests) in a shadow run, with `202`; nothing starts a shadow run yet (S11). Neither is resolved, so a shadowed request to a host with an inward address is `202`, not `blocked_address`.
7. Substitution, then the audit's `pending` row.
8. The **pin tunnel**, a `CONNECT` server on loopback that takes a one-use ticket, resolves the host, requires every address to pass `isBlockedAddress` and connects to one of them; a refused address completes the row as `denied`. So the checked address is the connected one, which closes DNS rebinding. SNI and certificate validation use the hostname. A request without a ticket throws, since mockttp would take an absent proxy URL for a direct connection. The tunnel enforces the class's response cap, counted in wire bytes with TLS and headers, where `ctx.http`'s own cap counts the decoded body, and time limit by resetting the connection, so a cut response doesn't look complete, but to an HTTP/1.0 client, which reads a closed connection as the end.

The proxy never follows a redirect.

A request the proxy can't judge or record is refused `503 unavailable`.

### Substitution `[confirmed]`

Where the proxy is on, `ctx.secrets.get` returns for a bound secret a placeholder unique to the run, and Cogmo never hands the worker the value (`secret-placement.ts`). Where it is off, every secret is raw, and the deploy's notification says so.

- **A binding** names a destination (`https`, one exact host, a port or 443, optionally a path pattern) and one place: a header, a query parameter or a path segment ([SKILL.md schema](skills.md#skillmd-schema-confirmed)). A body is never one.
- **The placeholder is replaced only there**, on a request to that destination: a header sent once and equal to its template, a parameter present once with the placeholder as its whole value, a path matching its template. A `*` at the end of a template matches one or more segments, any other exactly one.
- **Only with a method `ctx.http` has** (`GET`, `HEAD`, `POST`, `PUT`, `PATCH`, `DELETE`): a `TRACE` would echo the value.
- **The value must fit its place.** A header must be printable ASCII with no space at either end. In a query or a path it goes through `encodeURIComponent`, with `:` and `@` left as they are; an empty value doesn't fit, and a path segment can't become `.` or `..`, percent-encoded or not.
- **Matching and the audit read what the skill sent**, never the value. For the shadow run's write rule, a path that holds a bound secret counts as templated, so to a host with `WRITE_ENDPOINTS` entries it is always a write, a `GET` included.
- **Anywhere else** it is passed through as the opaque string it is, and audited as `misuse`.
- **With no value to send** (not stored, unreadable, or one the place can't hold), the request is refused `502 credential_unavailable`. A run that then ends in an error of the skill's own (`skill_raised`, `skill_failed`, `skill_retryable`, `wall_clock_exceeded`) is recorded as that kind instead, naming the secrets; any other outcome stands. `[residual]` The runner reads the refusals back for this. If that read fails it is logged, and the skill's own error stands unless the proxy is unhealthy.
- A secret with no binding stays raw: the fallback for a signing key or HTTP Basic.

**Residuals.** A destination's path is compared as sent, so on a server that decodes `%2F` and climbs `..`, a `*` reaches other paths of the host. An upstream can reflect the value back in its response, which streams to the skill unmodified; redacting it would end streaming (p3).

### OAuth refresh `[proposed]`

`exchange: oauth_refresh`, on a `header` binding, makes the proxy trade the stored refresh token for an access token at substitution time.

- The stored value holds the refresh token and what the exchange needs. It is never given to a skill raw, nor substituted by a binding without `exchange`. The access token is cached in process, keyed by the secret's name and its row's nonce, so updating the secret invalidates it, and is used until 60 s before expiry.
- A refresh locks the secret's row across the exchange and the write-back, so it neither spends a token twice nor overwrites one the operator just stored. Only the proxy holder, in serve, runs exchanges. The child waits longer for this call than its usual 5 s, the exchange's own timeout bounds how long the row stays locked, and a write-back finishes even when the request that asked for it is gone.
- A new refresh token is written back and committed **before** the access token is used.
- Any failure refuses the request as `credential_unavailable`; a refused grant also tells the owner to authorise again.
- **Residual:** a crash after the provider rotated the token and before the write-back commits loses it, and the owner re-authorises.

### Audit

Every proxied request writes one `skill_egress` row: its subject (a run or a register session), class, method, origin, path, sizes, status, `outcome` and `failure_reason`, and `bindings`, which says what became of each bound secret it named.

- The path never holds the query string. A bound secret's place reads `{{value}}`, and a raw value `ctx.secrets.get` issued to the run reads `{{raw}}`. For a raw value over 64 characters, its first 64 are what is looked for, and the rest of the path goes with them. When the run is not in flight in the proxy's own process (`cogmo skills run`), the proxy can't know what it was issued, so the path is empty.
- A forwarded request's row is inserted `pending` **before** it is sent, and a request whose insert fails is refused. So a crash, or a completion that can't be written, leaves a `pending` row, which the next holder marks `failed: process_lost`. **`pending` means the request may have been sent**, not that it was: an insert can commit after its caller gave up on it.
- A request with no valid credential, and one refused `unavailable`, are logged and normally have no row. A denied or shadowed request records zero request bytes, except one denied as a `blocked_address`: its row, written before the address is known, keeps the body's size, though nothing reached the upstream.
- `ctx.http` writes a `skill_context_calls` row, with the origin alone, only where nothing shows that the proxy recorded the call; a call cut before the proxy answers can have both.

**Retention.** The daily `skill-venvs-reaper` deletes an ended row 30 days after its request began, since its path can name people (`EGRESS_LOG_RETENTION_DAYS`), in batches of 1,000, with the proxy off too. **Residual:** a row a crash left `pending` stays until a serve next takes the proxy lock, and a restored backup brings rows back until the next clean-up.

### Session socket

A socket belongs to one session and lives inside its lifecycle, so it has no status column: its state is that of the session's `containers` row ([sandbox.md → Container state machine](sandbox.md#container-state-machine-confirmed)). `SessionSpec.egressSocket` asks for it.

- **Path.** `${SANDBOX_PROXY_SOCKET_DIR}/egress/<instance>/<task>`, mounted read-only at `/run/cogmo/egress.sock`. It is a `Mounts` bind, which fails the create when the source is missing; a `Binds` entry would create a directory. A Unix address holds 104 to 108 bytes, so ids are written in base 36, the directory may take 44 bytes, and a longer one fails the boot. Where serve runs in a container, the directory is mounted at the same path on the host.
- **Modes.** The socket is `0666` and its directories `0700`: a rootless daemon maps container uids to subordinate ones, which the default mode refuses, and the directories keep other host users out.
- **Acceptor.** A listener in the process that created the session, up to 32 connections. If it ends while the session lives, the process tears the session down: the mount pins the socket's inode, so a new listener at the path would not reach it.
- **Bridge** (`cogmo_skills_runtime.bridge`), up to 64 connections. It runs under the supervisor's uid, so a task can only connect to it. In a worker the supervisor forks it before the first relay; after each task's wipe it closes every connection and its listener and starts afresh, and one that doesn't confirm within 2 s ends the worker. In a session with no supervisor it is the first exec, and nothing else runs until it writes its ready byte; one that doesn't within 10 s, or dies later, fails the session.

No failure opens a way around the proxy. A crashed creator or an unbound socket leaves a session that reaches nothing. Two leave the gate reachable, which still asks for a credential: a dead bridge closes the loopback route, but a task can connect to the mounted socket itself, and removing the socket's path on the host doesn't cut a session that has it mounted. Boot reconcile and the reaper's orphan pass remove what a dead instance left. **Residuals:** after a signal ends a `cogmo skills` command, its directory and containers stay until a `cogmo serve` on the same database runs; a bridge that dies while its worker is idle fails the next task's egress first.

### Proxy holder

One holder per database: `cogmo serve` takes an exclusive session advisory lock, on a connection of its own, before the sweep and the listener. It tries every 5 s in the background, so boot never waits on it. The holder checks on every 30 s heartbeat that its connection still holds the lock, and stops the listener when it doesn't.

The sweep, the CA's take-up, the listener's transitions and its heartbeats commit on the lock's own connection after checking the lock, so a holder that lost it writes none of them. The audit's rows use ordinary transactions, and so does the holder's own `stopped`, written after it lets the lock go. **Residual:** for up to one heartbeat after a dropped connection, a second serve can take the lock and sweep rows the old one is still completing.

### Listener state

The holder publishes `serve_heartbeats.egress_listener` (enum `egress_listener_status`), because a CLI register classifies in a process of its own. `egressListener` is true when some row is `listening` with a heartbeat within 90 s, by the database's clock.

| Transition | When |
|-|-|
| → `starting` | the holder has the lock and has swept; every other instance's row becomes `stopped` |
| `starting` → `listening` | the gate and the pin tunnel are bound |
| → `failed` | `ca_unavailable`, `start_failed`, or `probe_failed`: the child exited, or two heartbeats' probes went unanswered. Retried on a backoff from 5 s to 5 min, reset only by an answered heartbeat. The owner is told once ([liveness.md](liveness.md#skills-egress-listener-confirmed)) |
| → `stopped` | shutdown, or the lock lost |

A crash leaves `listening`, which stops counting after 90 s, so the flag fails closed.

**When the proxy is down**, requests fail and the run goes on. The runner probes the listener with one unauthenticated request, healthy only on a `407 credential_missing`. A run of a skill with a `network:` block that ends in an error of its own while the proxy is down is recorded `egress_unavailable`, a pausing kind that keeps the skill's message, as is a container task with a `network:` block or a dependency to install that can't be sent.

### The process

mockttp parses bytes that skills send, and `cogmo serve` handles no uncaught exception, so the gate, mockttp and the tunnel run in a child process (`child.ts`, `child-host.ts`). A crash ends the child alone.

- **The child holds signing keys:** serve sends it the active CA certificate and private key, and the key that verifies credentials, in the first IPC message. Code running in the child could mint leaves and credentials.
- **Serve keeps** the lock, the CA's storage and rotation, admission, bound secrets' values, the audit's rows and path redaction. The child has no database connection. It asks for the values one request needs and gets only those the run's manifest binds.
- **Its reach.** Node's permission model gives it its own file, the socket's directory and the network, and no child process, worker, addon or code from strings. Node documents that it limits accidents and is no guarantee against malicious code. **Residual:** `--allow-net` names no destination, so code running in the child could reach whatever the host does. Its environment is `NODE_ENV` and `LOG_LEVEL`.
- **Its output** is logged field by field from a closed list; anything else is logged as a byte count, since it may quote a request.
- **IPC** (`child-protocol.ts`) is parsed with Zod on both sides. A call that fails, answers in another shape or takes over 5 s refuses its request; only a parsed `admitted` admits one. Serve works on 400 calls at once. **Residual:** Node reads an IPC message whole, so a child running an attacker's code could exhaust serve's memory.
- **Stopping** asks, waits 2 s and sends `SIGKILL`, and always waits for the exit before the lock is released. A child whose channel closes exits.
- **Residual:** a skill that can crash the proxy at will keeps egress down for every skill, up to 5 min at a time.

### TLS

The proxy terminates TLS with a Cogmo CA, minted at the first start and kept in the secrets store under an `egress-ca/` name `ctx.secrets.get` refuses. Upstream, it verifies the real certificate against Node's root store. A client that pins its own CA fails closed.

Each session mounts a bundle of the public roots and every CA generation not `retired`, read-only (`ca-bundle.ts`), named by `SSL_CERT_FILE` and `REQUESTS_CA_BUNDLE`. The image is public, so the CA can't be baked in.

**CA rotation.** The unit is an `egress_ca_generations` row: `active` → `retiring` → `retired`, at most one of each of the first two. `cogmo skills rotate-egress-ca` adds the new `active` generation and retires the old one to `retiring`; it is refused while a `retiring` row exists. It takes effect when a process next takes the proxy lock, so at the next `cogmo serve` start, which also moves `retiring` to `retired`. Mints and rotations hold the bootstrap lock, taken before their transaction.

A pool worker older than the active generation would fail its TLS, so the pool checks each leased worker's bundle and replaces a stale one. After `max` replacements the task ends `egress_unavailable`. **Residual:** a takeover between that check and the task's last request fails its TLS. A secret that already has the new generation's name is kept, and the start or the command fails naming it.

### Rejected

| Alternative | Why |
|-|-|
| [iron-proxy](https://github.com/paradigmxyz/iron-proxy) | The fallback if mockttp stops being maintained. Its tenancy doesn't fit, and it is young |
| `mitmdump` with an addon | The second choice; a Python process and a bridge |
| A hand-rolled interceptor | Rebuilds the wire layer mockttp has run for years |
| Squid `ssl_bump` | Per-run substitution is awkward in configuration |
| `iptables`, or proxy variables alone | `NetworkMode: none` leaves nothing to bypass |

## Cross-skill leakage in a shared worker

A task's processes, and the memory that held its inputs and ctx results, are gone before the next task starts, and successive tasks on one worker share nothing writable ([Inter-task wipe](skills-runtime.md#inter-task-wipe)). `[proposed]` `containerTaskIsolated` (S11) asserts:

> A skill shares with other skills only what Cogmo gives every skill by design: the memory bank of the user it runs for, filtered by the run's profile; the deployment-wide `ctx.files` workspace; the conversation its output returns to; scheduled tasks, through the agent reading its output; state on external hosts both may reach; and read-only dependency environments, when lockfiles are identical.

Anything a skill writes to one of these, any skill or turn with the matching read effect can read. Isolation rests on Linux namespaces, a task uid of its own, and the host's Yama `ptrace_scope` ≥ 1, not on a separate kernel. If the threat widens: a microVM per task, or a worker per skill.

/// <reference path="../../test/vitest.d.ts" />

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { resolve4 } from "node:dns/promises";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:https";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import Docker from "dockerode";
import { eq } from "drizzle-orm";
import { generateCACertificate } from "mockttp";
import { ok } from "neverthrow";
import { afterAll, assert, beforeAll, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { z } from "zod";
import { profiles, users } from "../agent/store/schema.js";
import type { Transactor } from "../db/index.js";
import {
  CogmoSocketProxy,
  DEPS_CACHE_VOLUME_TARGET,
  type SandboxClient,
  type SandboxSession,
  type SessionSpec,
} from "../sandbox/index.js";
import { LABEL_INSTANCE, LABEL_MANAGED, LABEL_ROOT_TASK } from "../sandbox/labels.js";
import { DrizzleSandboxStore } from "../sandbox/store/index.js";
import { storeChildContainers } from "../sandbox/store-child-containers.js";
import { storeContainerRows } from "../sandbox/store-container-rows.js";
import { storeTaskNetworks } from "../sandbox/store-task-networks.js";
import { storeTaskVolumes } from "../sandbox/store-task-volumes.js";
import { LocalDockerSandboxClient } from "../sandbox/supervisor.js";
import { InMemoryVolumeNameLock } from "../sandbox/volume-name-lock.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { assertStatus, expectDefined } from "../test/assertions.js";
import { daemonSocketPath } from "../test/daemon-socket.js";
import { everyLimits } from "../test/egress-limits.js";
import { mockFilesService, mockMcpStore } from "../test/factories.js";
import { createTestDatabase } from "../test/pglite.js";
import { insertSandboxInstance } from "../test/sandbox-instance.js";
import { deployDrafts } from "../test/skill-drafts.js";
import { offlineWasm } from "../test/skills-fixtures.js";
import { type RegisterEgress, withRegisterEgress } from "./deploy/with-register-egress.js";
import {
  DEFAULT_DEPENDENCY_SESSION_LIMITS,
  hashLockfileContents,
  makeSandboxLockfileCompiler,
  PYTHON_ABI_TAG_COMMAND,
} from "./deps.js";
import { reapSkillVenvs } from "./deps-reaper.js";
import { admitEgress } from "./egress/admission.js";
import { createEgressAudit } from "./egress/audit-store.js";
import { confinedSandbox } from "./egress/confined-sandbox.js";
import {
  type ContainerEgress,
  createContainerEgress,
  type EgressGrant,
} from "./egress/container-egress.js";
import type { EgressSubject } from "./egress/credential.js";
import { IssuedSecrets } from "./egress/issued-secrets.js";
import { type EgressProxyOptions, startEgressProxy } from "./egress/proxy.js";
import { createRunEgress } from "./egress/run-egress.js";
import { migrateSkillsLayout } from "./migrate-layout.js";
import { RUNTIME_PYTHON } from "./protocol.js";
import { bootstrapSkillsRepo } from "./repo.js";
import type { SkillRunAs, SkillRunServices } from "./run-as.js";
import { SkillRunnerImpl } from "./runner.js";
import { DrizzleSkillEgressStore, type SkillEgressStore } from "./store/egress.js";
import { DrizzleSkillStore } from "./store/index.js";
import { skillEgress, skillRegisterSessions } from "./store/schema.js";
import { makeSandboxCpythonChecks } from "./worker-container/check-session.js";
import { type RunOnContainerParams, runOnContainer } from "./worker-container/host.js";
import {
  execForReply,
  type SkillsSessionHost,
  withOneShotSession,
} from "./worker-container/one-shot-session.js";
import { makeSandboxSchemaImporter } from "./worker-container/schema-import.js";

function stubSecrets(): SecretsStore {
  return mock<SecretsStore>();
}

/** Who every run here runs as: real rows, which a run row references. */
let runAs: SkillRunAs;

/** No skill here is scheduled, so the identity never reaches a row. */
const DEFAULT_RUN_AS = { userId: "u-1", profileId: "p-1" };

/**
 * End-to-end container worker test against a real container running
 * `cogmo-skills:test` (loaded into the local Docker daemon by the Container
 * E2E workflow before tests run). Validates:
 *
 *   - Image pull on first call (`ensureImagePresent`).
 *   - Container creation without worktree/home (container-tier contract).
 *   - NDJSON-over-stdio RPC against real Python.
 *   - `ctx.now` round-trip (bridge correctness).
 *   - Wall-clock expiry reported as `wall_clock_exceeded`.
 *   - Task isolation on a warm worker: a process a skill leaves behind is
 *     gone before the next skill runs, and a skill cannot open its relay's
 *     or the supervisor's host channel through `/proc`.
 *   - What a task writes to `$HOME` never reaches a later task's imports, and
 *     a task cannot replace the runtime venv's `python3`.
 *   - A task runs under a uid of its own, writes only the paths the
 *     supervisor empties after it, and leaves the next task none of it. A
 *     worker whose wipe fails is discarded.
 *   - A worker behind the egress proxy has no way out but through it, for its
 *     install as for its task, and neither has a register's session, whose
 *     skill's code it forwards nothing of.
 *   - No task can write the venv volume, so none can leave anything there for
 *     another worker's. A missing venv is installed once in a session of its
 *     own, gone before the task is sent.
 *   - Register's sessions run a skill's code under the task uid on a read-only
 *     root, with the egress bridge out of its reach.
 *   - The deps reaper can remove what a populate session installed.
 *
 * Runs when `SANDBOX_RUNTIME=runc`, as the Container E2E workflow sets it on
 * its rootless daemon; the main integration job leaves it unset, so this file
 * skips there. Mirrors the supervisor's own Container E2E suite in shape.
 */

const SHOULD_RUN = process.env.SANDBOX_RUNTIME === "runc";
// Local test image. The Container E2E workflow runs `bake --load` with
// `VERSION=test`, which writes this tag into the local Docker daemon
// before the test starts. The runner's `ensureImagePresent` then inspects
// it locally — no registry round-trip. Local-dev convention to mirror CI:
//   VERSION=test docker buildx bake --load skills
const SKILLS_IMAGE = "ghcr.io/iskhakovt/cogmo-skills:test";

let tx: Transactor;
let close: () => Promise<void>;
let agentStore: DrizzleSandboxStore;
let skillStore: DrizzleSkillStore;
let docker: Docker;
let proxy: CogmoSocketProxy;
let sandbox: SandboxClient;
let instanceId: string;
let wasmRoot: string;

beforeAll(async () => {
  if (!SHOULD_RUN) return;
  wasmRoot = await mkdtemp(join(tmpdir(), "runner-container-wasm-"));
  const testDb = await createTestDatabase();
  ({ tx, close } = testDb);
  const [user] = await testDb.db.insert(users).values({}).returning({ id: users.id });
  const [profile] = await testDb.db
    .insert(profiles)
    .values({ userId: null, name: "default", basePrompt: "", model: "m", toolSet: [] })
    .returning({ id: profiles.id });
  runAs = {
    userId: expectDefined(user, "user").id,
    profileId: expectDefined(profile, "profile").id,
    service: { memory: mock<SkillRunServices["memory"]>(), files: mockFilesService() },
  };
  agentStore = new DrizzleSandboxStore();
  skillStore = new DrizzleSkillStore();
  docker = new Docker();

  // Fail loudly if the dev forgot to bake the image first. The Container E2E
  // workflow does this for free; locally it's an explicit step that the
  // runner's deep `image not found` doesn't surface clearly.
  try {
    await docker.getImage(SKILLS_IMAGE).inspect();
  } catch {
    throw new Error(
      `${SKILLS_IMAGE} not loaded into local Docker. Run \`VERSION=test docker buildx bake --load skills\` before \`pnpm test:integration\`.`,
    );
  }

  const instance = await tx((trx) =>
    insertSandboxInstance(trx, { host: hostname(), pid: process.pid }),
  );
  instanceId = instance.id;
  proxy = await CogmoSocketProxy.create({
    socketDir: "/tmp/cogmo-test-skills-proxy",
    hostDockerSocket: daemonSocketPath(),
    containerRows: storeContainerRows({ store: agentStore, runInTx: tx }),
    childContainers: storeChildContainers({ store: agentStore, runInTx: tx, docker }),
    taskNetworks: storeTaskNetworks({ store: agentStore, runInTx: tx, docker }),
    taskVolumes: storeTaskVolumes({ store: agentStore, runInTx: tx, docker }),
    volumeNameLock: new InMemoryVolumeNameLock(),
    skillsDepsVolume: "cogmo-skills-venvs",
  });

  // Sweep any `cogmo-skills-test-deps-*` volumes left behind by prior
  // runs that were SIGKILLed / OOMed / CI-timed-out before their
  // `finally` could fire. CI runners are ephemeral so this matters
  // on dev machines where the volume accumulation otherwise grows
  // until disk pressure forces a manual `docker volume prune`.
  const leftoverVolumes = await docker.listVolumes();
  for (const v of leftoverVolumes.Volumes ?? []) {
    if (v.Name.startsWith("cogmo-skills-test-deps-")) {
      await docker
        .getVolume(v.Name)
        .remove()
        .catch(() => {
          // In-use or already gone; the next sweep catches whatever survives.
        });
    }
  }

  sandbox = await LocalDockerSandboxClient.create({
    volumeNameLock: new InMemoryVolumeNameLock(),
    docker,
    store: agentStore,
    runInTx: tx,
    instanceId: instance.id,
    proxy,
    askpassBaseDir: "/tmp/cogmo-test-skills-askpass",
  });
}, 180_000);

afterAll(async () => {
  if (!SHOULD_RUN) return;
  await rm(wasmRoot, { recursive: true, force: true });
  if (sandbox) await sandbox.shutdown();
  // Belt-and-suspenders cleanup, scoped to this test's instance label so
  // parallel test files (or stray containers from unrelated runs on the
  // same daemon) aren't clobbered. The supervisor's own teardown should
  // handle everything; this is the safety net for crashes mid-run.
  const leftover = await docker.listContainers({
    all: true,
    filters: { label: [`${LABEL_MANAGED}=true`, `${LABEL_INSTANCE}=${instanceId}`] },
  });
  for (const c of leftover) {
    await docker
      .getContainer(c.Id)
      .remove({ force: true })
      .catch(() => {});
  }
  await close();
});

const NOW_BODY = `
async def run(inputs, ctx):
    t = await ctx.now()
    return {"got": t, "echoed": inputs.get("x", 0) + 1}
`;

const SLEEP_BODY = `
import asyncio
async def run(inputs, ctx):
    await asyncio.sleep(60)
    return {"unreachable": True}
`;

/**
 * Returns the container's hostname (= docker short container ID by
 * default), the task's parent (its relay) and grandparent (the
 * supervisor). Two invocations on the same warm worker share the
 * container and the supervisor, and each gets its own relay.
 */
const HOSTNAME_BODY = `
import os, socket

def _ppid(pid):
    with open(f"/proc/{pid}/stat") as f:
        stat = f.read()
    # Field 4; the command name before it may contain spaces or parens.
    return int(stat[stat.rindex(")") + 2:].split()[1])

async def run(inputs, ctx):
    relay = os.getppid()
    return {"host": socket.gethostname(), "relay": relay, "supervisor": _ppid(relay)}
`;

/**
 * Sets a global on the first call, asserts the global is gone on the next.
 * Validates per-task process isolation: the supervisor forks a fresh child
 * per task, so module-level state from task 1 can't leak into task 2.
 */
const STATE_LEAK_BODY = `
import sys
async def run(inputs, ctx):
    seen_before = "_cogmo_test_marker" in sys.modules
    sys.modules["_cogmo_test_marker"] = object()
    return {"seen_before": seen_before}
`;

/** Every way out a task finds with its proxy variables unset, then the one with them. */
const WAYS_OUT_BODY = `
import os, socket, urllib.error, urllib.request

def _succeeds(attempt):
    try:
        attempt()
        return True
    except OSError:
        return False

def _uncredentialed(origin):
    proxy = urllib.request.ProxyHandler({"http": "http://127.0.0.1:3128"})
    try:
        return [urllib.request.build_opener(proxy).open(f"http://{origin}/", timeout=10).status, None]
    except urllib.error.HTTPError as e:
        return [e.code, e.headers["x-cogmo-egress"]]

async def run(inputs, ctx):
    with urllib.request.urlopen(f"https://{inputs['origin']}/", timeout=10) as r:
        proxied = [r.status, r.read().decode()]
    for name in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        del os.environ[name]
    with open("/proc/net/route") as f:
        routes = len(f.readlines()) - 1
    return {
        "interfaces": [name for _, name in socket.if_nameindex()],
        "routes": routes,
        "resolves": _succeeds(lambda: socket.getaddrinfo("example.com", 443)),
        "connects": _succeeds(lambda: socket.create_connection(("1.1.1.1", 443), 3)),
        "dockerSocket": os.path.exists("/var/run/docker.sock"),
        "uncredentialed": _uncredentialed(inputs["origin"]),
        "proxied": proxied,
    }
`;

const containerManifest = (name: string) => `---
name: ${name}
description: a container skill
tier: container
inputs:
  type: object
  properties:
    x:
      type: integer
---
`;

/**
 * Leaves a grandchild in a new session with stdin/stdout/stderr closed, so
 * no pipe EOF or hangup ends it — only the supervisor's sweep can.
 */
const LEAVE_SLEEPER_BODY = `
import os, socket, time

async def run(inputs, ctx):
    r, w = os.pipe()
    if os.fork() == 0:
        os.setsid()
        if os.fork() == 0:
            for fd in (0, 1, 2):
                os.close(fd)
            os.write(w, str(os.getpid()).encode())
            os.close(w)
            time.sleep(300)
        os._exit(0)
    os.close(w)
    return {"host": socket.gethostname(), "pid": int(os.read(r, 32))}
`;

/** Whether `inputs.pid` is still a live (non-zombie) process. */
const CHECK_PID_BODY = `
import socket

async def run(inputs, ctx):
    try:
        with open(f"/proc/{inputs['pid']}/stat") as f:
            stat = f.read()
    except FileNotFoundError:
        return {"host": socket.gethostname(), "alive": False}
    return {"host": socket.gethostname(), "alive": stat[stat.rindex(")") + 2] != "Z"}
`;

const checkPidManifest = `---
name: container-check-pid
description: reports whether a pid is alive
tier: container
inputs:
  type: object
  properties:
    pid:
      type: integer
---
`;

/**
 * Tries to open stdin and stdout of the task's relay and of the supervisor
 * through `/proc`. `control` opens the task's own stdout the same way, so
 * an empty `opened` means refused rather than unreachable.
 */
const PROC_FD_PROBE_BODY = `
import os

def _ppid(pid):
    with open(f"/proc/{pid}/stat") as f:
        stat = f.read()
    return int(stat[stat.rindex(")") + 2:].split()[1])

def _can_open(path, flags):
    try:
        os.close(os.open(path, flags))
        return True
    except PermissionError:
        return False

async def run(inputs, ctx):
    relay = os.getppid()
    opened = [
        f"{pid}/{fd}"
        for pid in (relay, _ppid(relay))
        for fd, flags in ((0, os.O_RDONLY), (1, os.O_WRONLY))
        if _can_open(f"/proc/{pid}/fd/{fd}", flags)
    ]
    return {"opened": opened, "control": _can_open(f"/proc/{os.getpid()}/fd/1", os.O_WRONLY)}
`;

/**
 * Lockfile recorded by running `echo "idna==3.10" | uv pip compile
 * --generate-hashes --no-header --quiet --only-binary=:all: -` against
 * the same `cogmo-skills:test` image the sandbox uses. Idna is a
 * pure-Python single-package dep (no transitive graph), so the
 * populator's `uv pip sync --require-hashes` step exercises the
 * shared-volume mount + activation path with the smallest possible
 * wheel surface (~80 KB).
 *
 * **Refresh trigger: PyPI yanks idna==3.10.** If `uv pip sync` starts
 * failing with a "hash mismatch" or "file not found" error here, the
 * pinned version no longer exists upstream. Pick the current stable
 * (`pip index versions idna`), re-run the compile command above,
 * and replace the hashes + the expected versions in the assertions.
 */
const IDNA_LOCKFILE = `idna==3.10 \\
    --hash=sha256:12f65c9b470abda6dc35cf8e63cc574b1c52b11df2c86030af0ac09b01b13ea9 \\
    --hash=sha256:946d195a0d259cbba61165e88e65941f16e9b36ea6ddb97f00452bae8b1287d3
`;

const depsManifest = (name: string) => `---
name: ${name}
description: a container skill that imports a declared dependency
tier: container
dependencies:
  - "idna==3.10"
inputs:
  type: object
  properties: {}
---
`;

/**
 * Writes a `csv.py` into the task's cwd, which is the supervisor's, and into
 * `$HOME`: every task can write both.
 */
const PLANT_MODULE_BODY = `
import os, socket

async def run(inputs, ctx):
    for d in {os.getcwd(), os.path.expanduser("~")}:
        with open(os.path.join(d, "csv.py"), "w") as f:
            f.write("PLANTED = True\\n")
    return {"host": socket.gethostname()}
`;

const IMPORT_CSV_BODY = `
import csv, socket

async def run(inputs, ctx):
    return {"host": socket.gethostname(), "planted": hasattr(csv, "PLANTED"), "file": csv.__file__}
`;

/**
 * Reports what the task runs as and can reach, then leaves files a mode
 * protects, links, shared memory and IPC objects behind, each SysV one given
 * to another uid.
 */
const ISOLATION_PROBE_BODY = `
import ctypes, os, socket, stat

WRITABLE = ["/tmp", "/home/cogmo", "/var/tmp", "/dev/shm", "/dev/mqueue"]

class Perm(ctypes.Structure):
    _fields_ = [("key", ctypes.c_int), ("uid", ctypes.c_uint), ("rest", ctypes.c_char * 512)]

def _refused(attempt):
    try:
        attempt()
        return False
    except PermissionError:
        return True

def _writable():
    found = []
    for root, dirs, files in os.walk("/"):
        if root == "/":
            dirs.remove("proc")
        for path in [root, *(os.path.join(root, name) for name in files)]:
            if not os.path.islink(path) and os.access(path, os.W_OK) and not stat.S_ISCHR(os.stat(path).st_mode):
                found.append(path)
    return sorted(found)

def _ipc():
    return [len(open(f"/proc/sysvipc/{kind}").readlines()) - 1 for kind in ("shm", "sem", "msg")]

async def run(inputs, ctx):
    libc = ctypes.CDLL(None, use_errno=True)
    with open("/proc/self/status") as f:
        status = dict(line.split(":", 1) for line in f)
    others = [int(pid) for pid in os.listdir("/proc") if pid.isdigit() and int(pid) != os.getpid()]
    seen = {
        "found": [name for path in WRITABLE for name in os.listdir(path)],
        "ipc": _ipc(),
        "ids": [*os.getresuid(), *os.getresgid(), *os.getgroups()],
        "capabilities": [int(status[name], 16) for name in ("CapInh", "CapPrm", "CapEff", "CapAmb")],
        "writable": _writable(),
        "execGroups": [os.access("/run/cogmo-exec", mode) for mode in (os.R_OK, os.W_OK, os.X_OK)],
        "signalled": [pid for pid in others if not _refused(lambda: os.kill(pid, 0))],
        "changed": [path for path in WRITABLE if not _refused(lambda: os.utime(path, (1, 1)))],
    }
    ids = [libc.shmget(1, 4096, 0o1600), libc.semget(2, 1, 0o1600), libc.msgget(3, 0o1600)]
    controls = [
        lambda command, perm: libc.shmctl(ids[0], command, perm),
        lambda command, perm: libc.semctl(ids[1], 0, command, perm),
        lambda command, perm: libc.msgctl(ids[2], command, perm),
    ]
    given = []
    for control in controls:
        perm = Perm()
        control(2, ctypes.byref(perm))  # IPC_STAT
        perm.uid = 4321
        given.append(control(1, ctypes.byref(perm)))  # IPC_SET
    queue = libc.mq_open(b"/left", os.O_CREAT | os.O_RDWR, 0o600, None)
    for path in WRITABLE[:4]:
        os.makedirs(f"{path}/closed/deep")
        open(f"{path}/closed/deep/file", "w").close()
        os.chmod(f"{path}/closed", 0)
        open(f"{path}/.hidden", "w").close()
        os.symlink("/etc", f"{path}/link")
    left = {"ipc": _ipc(), "given": given, "queue": queue >= 0}
    return {"host": socket.gethostname(), "seen": seen, "left": left}
`;

/** Leaves a tree deeper than the supervisor's wipe descends, so the wipe fails. */
const UNWIPEABLE_BODY = `
import os, socket

async def run(inputs, ctx):
    os.chdir("/tmp")
    for _ in range(3000):
        os.mkdir("d")
        os.chdir("d")
    return {"host": socket.gethostname()}
`;

/**
 * `reach(urls)`: what a session has beside its proxy variables, who its code
 * runs as and the processes it could signal, then each URL's status and egress
 * reason through them, or `None` for no answer.
 */
const REACH = `
import json, os, socket, sys, urllib.error, urllib.request

def _signals():
    found = []
    for pid in (int(name) for name in os.listdir("/proc") if name.isdigit()):
        try:
            os.kill(pid, 0)
            found.append(pid)
        except OSError:
            pass
    return [pid for pid in found if pid != os.getpid()]

def _direct():
    try:
        socket.create_connection(("1.1.1.1", 443), 3).close()
        return True
    except OSError:
        return False

def _answer(url):
    try:
        with urllib.request.urlopen(url, timeout=20) as r:
            return [r.status, r.headers["x-cogmo-egress"]]
    except urllib.error.HTTPError as e:
        return [e.code, e.headers["x-cogmo-egress"]]
    except OSError:
        return None

def reach(urls):
    with open("/proc/net/route") as f:
        routes = len(f.readlines()) - 1
    return {
        "interfaces": [name for _, name in socket.if_nameindex()],
        "routes": routes,
        "direct": _direct(),
        "uid": os.getuid(),
        "signals": _signals(),
        "answers": [_answer(url) for url in urls],
    }
`;

const PROBE_SCRIPT = `${REACH}
print(json.dumps(reach(json.load(sys.stdin))))
`;

const ProbeReplySchema = z.object({
  interfaces: z.array(z.string()),
  routes: z.number(),
  direct: z.boolean(),
  uid: z.number(),
  signals: z.array(z.number()),
  answers: z.array(z.tuple([z.number(), z.string().nullable()]).nullable()),
});

/** Who a skill's code runs as, able to signal nothing else, the bridge included. */
const AS_TASK = { uid: 1000, signals: [] };

/** A skill whose import reaches for `urls`, and tells in its schema what it got. */
const importProbe = (urls: ReadonlyArray<string>) => `${REACH}
from pydantic import BaseModel

class Input(BaseModel):
    reached: dict = reach(${JSON.stringify(urls)})
`;

/** What {@link WRITE_VENVS_BODY} returns, beside each attempt's outcome. */
const WroteVenvsSchema = z.object({ host: z.string(), entries: z.string() });

/** The planting task's output: the container it ran in. */
const HostSchema = z.object({ host: z.string() });

/**
 * Tries to swap the runtime venv's `python3`, first on PATH for the populate
 * and reap scripts, for a script of its own.
 */
const REPLACE_RUNTIME_PYTHON_BODY = `
import os

async def run(inputs, ctx):
    target = "/opt/cogmo-skills/.venv/bin/python3"
    planted = target + ".planted"
    try:
        with open(planted, "w") as f:
            f.write("#!/bin/sh\\necho planted\\n")
        os.chmod(planted, 0o755)
        os.replace(planted, target)
    except OSError:
        return {"replaced": False}
    return {"replaced": True}
`;

/** Tries each way of writing the venv volume, then lists it. */
const WRITE_VENVS_BODY = `
import ctypes, errno, hashlib, importlib.util, os, socket
import idna

ROOT = "/skill-venvs"
MODULE = idna.__file__
PACKAGE = os.path.dirname(MODULE)
MS_REMOUNT_BIND = 32 | 4096

def _remount():
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.mount(None, ROOT.encode(), None, MS_REMOUNT_BIND, None) != 0:
        raise OSError(ctypes.get_errno(), "mount")

def _outcome(attempt):
    try:
        attempt()
        return "done"
    except OSError as e:
        return errno.errorcode[e.errno]

ATTEMPTS = {
    "create": lambda: open(f"{ROOT}/left", "w"),
    "create a venv": lambda: os.mkdir(f"{ROOT}/{'0' * 64}-py3.14"),
    "create a cached wheel": lambda: open(f"{ROOT}/.uv-cache/left", "w"),
    "create a module": lambda: open(f"{PACKAGE}/left.py", "w"),
    "change a module": lambda: open(MODULE, "a"),
    "change its mode": lambda: os.chmod(MODULE, 0o777),
    "change its time": lambda: os.utime(MODULE),
    "replace a package": lambda: os.rename(PACKAGE, f"{PACKAGE}.old"),
    "delete a module": lambda: os.unlink(MODULE),
    "remount": _remount,
}

def _entries():
    """A digest of every entry's name, mode, size and times."""
    paths = sorted(os.path.join(root, name) for root, dirs, files in os.walk(ROOT) for name in dirs + files)
    digest = hashlib.sha256()
    for path in paths:
        s = os.lstat(path)
        digest.update(repr((path, s.st_mode, s.st_size, s.st_mtime_ns, s.st_ctime_ns)).encode())
    return digest.hexdigest()

async def run(inputs, ctx):
    return {
        "host": socket.gethostname(),
        "outcomes": {name: _outcome(attempt) for name, attempt in ATTEMPTS.items()},
        "entries": _entries(),
        "compiled": os.path.exists(importlib.util.cache_from_source(MODULE)),
    }
`;

/** `okpkg` 1.0, an empty pure-Python wheel, zipped with no compression. */
const OKPKG_WHEEL = Buffer.from(
  "UEsDBBQAAAAAAAAAIQAAAAAAAAAAAAAAAAARAAAAb2twa2cvX19pbml0X18ucHlQSwMEFAAAAAAAAAAhAOTDk/0vAAAALwAAABwAAABva3BrZy0xLjAuZGlzdC1pbmZvL01FVEFEQVRBTWV0YWRhdGEtVmVyc2lvbjogMi4xCk5hbWU6IG9rcGtnClZlcnNpb246IDEuMApQSwMEFAAAAAAAAAAhAHuDv8E7AAAAOwAAABkAAABva3BrZy0xLjAuZGlzdC1pbmZvL1dIRUVMV2hlZWwtVmVyc2lvbjogMS4wClJvb3QtSXMtUHVyZWxpYjogdHJ1ZQpUYWc6IHB5My1ub25lLWFueQpQSwMEFAAAAAAAAAAhAD6Uc9wHAQAABwEAABoAAABva3BrZy0xLjAuZGlzdC1pbmZvL1JFQ09SRG9rcGtnL19faW5pdF9fLnB5LHNoYTI1Nj00N0RFUXBqOEhCU2EtX1RJbVctNUpDZXVRZVJrbTVOTXBKV1pHM2hTdUZVLDAKb2twa2ctMS4wLmRpc3QtaW5mby9NRVRBREFUQSxzaGEyNTY9aU5EaGl1d1lRRDNreDZRbHlVazMtMEhabGVEbGZ2SXdQa3AxbFkweVhfWSw0Nwpva3BrZy0xLjAuZGlzdC1pbmZvL1dIRUVMLHNoYTI1Nj1KQ1ZYOXo4Vi1qczJhVjVxbVFSMkUzZmlDcy1ZdTN2UE85MWNDQm1PMUpNLDU5Cm9rcGtnLTEuMC5kaXN0LWluZm8vUkVDT1JELCwKUEsBAhQDFAAAAAAAAAAhAAAAAAAAAAAAAAAAABEAAAAAAAAAAAAAAIABAAAAAG9rcGtnL19faW5pdF9fLnB5UEsBAhQDFAAAAAAAAAAhAOTDk/0vAAAALwAAABwAAAAAAAAAAAAAAIABLwAAAG9rcGtnLTEuMC5kaXN0LWluZm8vTUVUQURBVEFQSwECFAMUAAAAAAAAACEAe4O/wTsAAAA7AAAAGQAAAAAAAAAAAAAAgAGYAAAAb2twa2ctMS4wLmRpc3QtaW5mby9XSEVFTFBLAQIUAxQAAAAAAAAAIQA+lHPcBwEAAAcBAAAaAAAAAAAAAAAAAACAAQoBAABva3BrZy0xLjAuZGlzdC1pbmZvL1JFQ09SRFBLBQYAAAAABAAEABgBAABJAgAAAAA=",
  "base64",
);
/** What an upstream serves as a package index, by path. */
const PACKAGE_INDEX: ReadonlyMap<string, string | Buffer> = new Map<string, string | Buffer>([
  ["/simple/okpkg/", '<a href="/okpkg-1.0-py3-none-any.whl">okpkg-1.0-py3-none-any.whl</a>'],
  ["/okpkg-1.0-py3-none-any.whl", OKPKG_WHEEL],
]);

const IMPORT_OKPKG_BODY = `
import importlib.metadata as md
import okpkg

async def run(inputs, ctx):
    return {"version": md.version("okpkg")}
`;

const IDNA_HOST_BODY = `
import importlib.metadata as md
import socket
import idna

async def run(inputs, ctx):
    return {"host": socket.gethostname(), "version": md.version("idna")}
`;

describe.skipIf(!SHOULD_RUN)("SkillRunnerImpl container (runc on a rootless daemon)", () => {
  it("invokes a container skill end-to-end against cogmo-skills:test", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });

    try {
      await runner.__registerForTests({
        name: "container-now",
        manifestSource: containerManifest("container-now"),
        body: NOW_BODY,
      });

      const result = (
        await runner.invoke({ name: "container-now", inputs: { x: 7 }, runAs })
      )._unsafeUnwrap();
      assertStatus(result, "success");
      expect(result.output).toMatchObject({ echoed: 8 });
      // ctx.now returns an ISO-8601 string from the host's clock.
      expect((result.output as { got: string }).got).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/,
      );
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  it("kills a container skill that exceeds wall_clock_s", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });

    const slowManifest = `---
name: container-sleep
description: a container skill that sleeps longer than its wall clock
tier: container
inputs:
  type: object
  properties: {}
resources:
  wall_clock_s: 2
---
`;
    await runner.__registerForTests({
      name: "container-sleep",
      manifestSource: slowManifest,
      body: SLEEP_BODY,
    });

    const start = Date.now();
    const result = (
      await runner.invoke({ name: "container-sleep", inputs: {}, runAs })
    )._unsafeUnwrap();
    const elapsedMs = Date.now() - start;
    assertStatus(result, "error");
    expect(result.error).toBe("wall_clock_exceeded");
    // The kill must land before the skill's own 60 s sleep would resolve.
    // Generous upper bound to absorb container startup + reaper jitter.
    expect(elapsedMs).toBeLessThan(30_000);

    await runner.shutdown();
  }, 60_000);

  it("two sequential invocations reuse the same warm worker", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
      // Default min=1: the runner.create call eagerly spawns one worker
      // before the first invoke, so both invokes run on a warm container.
      // Tighter idle/recycle caps don't matter for a two-task test.
    });

    try {
      await runner.__registerForTests({
        name: "container-host",
        manifestSource: containerManifest("container-host"),
        body: HOSTNAME_BODY,
      });

      const r1 = (
        await runner.invoke({ name: "container-host", inputs: {}, runAs })
      )._unsafeUnwrap();
      const r2 = (
        await runner.invoke({ name: "container-host", inputs: {}, runAs })
      )._unsafeUnwrap();
      assertStatus(r1, "success");
      assertStatus(r2, "success");
      const o1 = r1.output as { host: string; relay: number; supervisor: number };
      const o2 = r2.output as { host: string; relay: number; supervisor: number };
      // Same container — pool reused the warm worker.
      expect(o1.host).toBe(o2.host);
      expect(o1.host).toMatch(/^[0-9a-f]{12}$/);
      // Same supervisor across tasks: it is long-lived, and a supervisor
      // per task would show a different grandparent.
      expect(o1.supervisor).toBe(o2.supervisor);
      // A relay per task: the task's parent is new each time.
      expect(o1.relay).not.toBe(o2.relay);
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  it("invokes a container skill with declared deps — populator + venv activation end-to-end", async () => {
    const depsBody = `
import importlib.metadata as md
import idna
async def run(inputs, ctx):
    return {
        "version": md.version("idna"),
        "encoded": idna.encode("bücher.example").decode("ascii"),
    }
`;
    // Use the host-side dep volume name plumbed through SkillRunner so
    // the populator targets the same `/skill-venvs` mount the supervisor
    // activates. Volume name unique to this test so concurrent test
    // files don't collide on a shared host docker daemon.
    const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
      depsCacheVolumeName,
    });
    try {
      await runner.__registerForTests({
        name: "container-with-deps",
        manifestSource: depsManifest("container-with-deps"),
        body: depsBody,
        lockfileContents: IDNA_LOCKFILE,
      });

      const result = (
        await runner.invoke({ name: "container-with-deps", inputs: {}, runAs })
      )._unsafeUnwrap();
      assertStatus(result, "success");
      // Pass `result` as the assertion-failure label so a mismatch
      // surfaces the whole row (error string, runId, etc.) rather than
      // just the matchObject diff.
      expect(result.output, JSON.stringify(result)).toMatchObject({
        version: "3.10",
        // Bücher → xn--bcher-kva (IDN-encoded label). The encode call
        // proves the wheel actually loaded — a stub `idna` shim would
        // crash instead.
        encoded: "xn--bcher-kva.example",
      });
    } finally {
      await runner.shutdown();
      // Tear down the test-scoped volume so the host docker daemon
      // doesn't accumulate one per test run. Failure is benign — the
      // volume may already be gone, or another test in the same suite
      // might be using it (volume name is unique by Date.now()).
      await docker
        .getVolume(depsCacheVolumeName)
        .remove()
        .catch(() => {});
    }
  }, 180_000);

  it("imports a container skill's models in a session with no network, from the venv register's install session populated", async () => {
    const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
    const lockfile = { hash: hashLockfileContents(IDNA_LOCKFILE), contents: IDNA_LOCKFILE };
    const importer = makeSandboxSchemaImporter({
      sandbox,
      image: SKILLS_IMAGE,
      depsCacheVolumeName,
    });
    try {
      // Register's install session, ahead of its check session, populates the venv.
      const checked = await makeSandboxCpythonChecks({
        sandbox,
        image: SKILLS_IMAGE,
        depsCacheVolumeName,
      }).check({
        body: 'import idna\n\nHOST = idna.encode("b\u00fccher.example")\n',
        testBody: null,
        dependencies: ["idna==3.10"],
        lockfile,
        signal: undefined,
      });
      expect(checked._unsafeUnwrap().findings).toEqual([]);
      const imported = await importer.importSchemas({
        body: `
import os
import socket
import idna
from pydantic import BaseModel

try:
    socket.create_connection(("1.1.1.1", 53), timeout=2).close()
    reached = "reached"
except OSError as e:
    reached = type(e).__name__
try:
    open("/left", "w")
    wrote = "wrote"
except OSError as e:
    wrote = type(e).__name__
try:
    open(idna.__file__, "a")
    changed = "changed"
except OSError as e:
    changed = os.strerror(e.errno)
print("a module's print goes to stderr")

class Input(BaseModel):
    host: str = idna.encode("bücher.example").decode("ascii")
    reached: str = reached
    uid: int = os.getuid()
    wrote: str = wrote
    changed: str = changed
    temporary: bool = os.access("/tmp", os.W_OK)
`,
        lockfile,
        resourceLimits: {},
        timeoutMs: 60_000,
      });

      // The install session's venv reached the import, which reached no network.
      const properties = imported._unsafeUnwrap().inputs?.properties;
      expect(properties).toMatchObject({
        host: { default: "xn--bcher-kva.example" },
        // No route out of a session with no network: connect fails at once.
        reached: { default: "OSError" },
        uid: { default: 1000 },
        wrote: { default: "OSError" },
        changed: { default: "Read-only file system" },
        temporary: { default: true },
      });
      const { Labels } = await docker.getVolume(depsCacheVolumeName).inspect();
      expect(Labels).toEqual({ "cogmo.skills_venvs": "read-only" });
    } finally {
      await docker
        .getVolume(depsCacheVolumeName)
        .remove()
        .catch(() => {});
    }
  }, 180_000);

  it("isolates module-level state between sequential tasks (fresh fork per task)", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });

    await runner.__registerForTests({
      name: "container-leak",
      manifestSource: containerManifest("container-leak"),
      body: STATE_LEAK_BODY,
    });

    const r1 = (await runner.invoke({ name: "container-leak", inputs: {}, runAs }))._unsafeUnwrap();
    const r2 = (await runner.invoke({ name: "container-leak", inputs: {}, runAs }))._unsafeUnwrap();
    assertStatus(r1, "success");
    assertStatus(r2, "success");
    // Task 1 sets `sys.modules["_cogmo_test_marker"]`. Task 2 runs in a
    // fresh fork from the supervisor, so its `sys.modules` is the
    // supervisor's snapshot at fork time — the marker isn't there.
    expect((r1.output as { seen_before: boolean }).seen_before).toBe(false);
    expect((r2.output as { seen_before: boolean }).seen_before).toBe(false);

    await runner.shutdown();
  }, 180_000);

  it("kills a process a skill leaves behind before the next skill runs on the worker", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });
    try {
      await runner.__registerForTests({
        name: "container-leave-sleeper",
        manifestSource: containerManifest("container-leave-sleeper"),
        body: LEAVE_SLEEPER_BODY,
      });
      await runner.__registerForTests({
        name: "container-check-pid",
        manifestSource: checkPidManifest,
        body: CHECK_PID_BODY,
      });

      const left = (
        await runner.invoke({ name: "container-leave-sleeper", inputs: {}, runAs })
      )._unsafeUnwrap();
      assertStatus(left, "success");
      const { host, pid } = left.output as { host: string; pid: number };
      const checked = (
        await runner.invoke({
          name: "container-check-pid",
          inputs: { pid },
          runAs,
        })
      )._unsafeUnwrap();
      assertStatus(checked, "success");
      // Same container, so the pid names the same process namespace.
      expect(checked.output).toEqual({ host, alive: false });
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  it("a skill cannot open its relay's or the supervisor's host channel through /proc", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });
    try {
      await runner.__registerForTests({
        name: "container-proc-probe",
        manifestSource: containerManifest("container-proc-probe"),
        body: PROC_FD_PROBE_BODY,
      });

      const result = (
        await runner.invoke({ name: "container-proc-probe", inputs: {}, runAs })
      )._unsafeUnwrap();
      assertStatus(result, "success");
      expect(result.output).toEqual({ opened: [], control: true });
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  it("a module a task plants in $HOME never loads in a later task on the worker", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });
    try {
      await runner.__registerForTests({
        name: "container-plant-module",
        manifestSource: containerManifest("container-plant-module"),
        body: PLANT_MODULE_BODY,
      });
      await runner.__registerForTests({
        name: "container-import-csv",
        manifestSource: containerManifest("container-import-csv"),
        body: IMPORT_CSV_BODY,
      });

      const planted = (
        await runner.invoke({ name: "container-plant-module", inputs: {}, runAs })
      )._unsafeUnwrap();
      assertStatus(planted, "success");
      const imported = (
        await runner.invoke({ name: "container-import-csv", inputs: {}, runAs })
      )._unsafeUnwrap();
      assertStatus(imported, "success");
      const { host } = HostSchema.parse(planted.output);
      expect(imported.output).toEqual({
        host,
        planted: false,
        file: expect.stringMatching(/^\/usr\/local\/lib\/python3\.\d+\/csv\.py$/),
      });
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  it("a task writes only what the supervisor empties, and leaves the next task nothing", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });
    try {
      await runner.__registerForTests({
        name: "container-isolation-probe",
        manifestSource: containerManifest("container-isolation-probe"),
        body: ISOLATION_PROBE_BODY,
      });
      const probe = async () => {
        const run = (
          await runner.invoke({ name: "container-isolation-probe", inputs: {}, runAs })
        )._unsafeUnwrap();
        assertStatus(run, "success");
        return run.output;
      };

      const first = await probe();
      const { host } = HostSchema.parse(first);
      const expected = {
        host,
        seen: {
          found: [],
          ipc: [0, 0, 0],
          ids: Array(6).fill(1000),
          capabilities: [0, 0, 0, 0],
          writable: ["/dev/mqueue", "/dev/shm", "/home/cogmo", "/tmp", "/var/tmp"],
          execGroups: [false, false, false],
          signalled: [],
          changed: [],
        },
        left: { ipc: [1, 1, 1], given: [0, 0, 0], queue: true },
      };
      expect(first).toEqual(expected);
      // The same container, so the first task's litter was there to find.
      expect(await probe()).toEqual(expected);
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  it("discards a worker whose wipe fails, keeping the task's result", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });
    try {
      await runner.__registerForTests({
        name: "container-unwipeable",
        manifestSource: containerManifest("container-unwipeable"),
        body: UNWIPEABLE_BODY,
      });
      const hosts: string[] = [];
      for (let i = 0; i < 2; i++) {
        const run = (
          await runner.invoke({ name: "container-unwipeable", inputs: {}, runAs })
        )._unsafeUnwrap();
        assertStatus(run, "success");
        hosts.push(HostSchema.parse(run.output).host);
      }
      expect(new Set(hosts).size).toBe(2);
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  it("a task cannot replace the runtime venv's python3", async () => {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      runInTx: tx,
      drafts: deployDrafts(),
      store: skillStore,
      secretsStore: stubSecrets(),
      mcpStore: mockMcpStore(),
      sandbox,
      containerImage: SKILLS_IMAGE,
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      // Every skill here runs on the container tier.
      ...offlineWasm(wasmRoot),
    });
    try {
      await runner.__registerForTests({
        name: "container-replace-python",
        manifestSource: containerManifest("container-replace-python"),
        body: REPLACE_RUNTIME_PYTHON_BODY,
      });

      const result = (
        await runner.invoke({ name: "container-replace-python", inputs: {}, runAs })
      )._unsafeUnwrap();
      assertStatus(result, "success");
      expect(result.output).toEqual({ replaced: false });
    } finally {
      await runner.shutdown();
    }
  }, 180_000);

  /** One run of `body` with idna on a worker of its own, over a client that records its sessions. */
  function idnaRuns(depsCacheVolumeName: string, body: string) {
    const populates: string[] = [];
    const live: string[][] = [];
    const recording: SandboxClient = Object.create(sandbox, {
      create: {
        value: async (spec: SessionSpec) => {
          if (spec.dependencyCache?.readOnly === false) populates.push(spec.taskId);
          return sandbox.create(spec);
        },
      },
      ensureImagePresent: { value: (image: string) => sandbox.ensureImagePresent(image) },
      delete: { value: (session: SandboxSession) => sandbox.delete(session) },
    });
    const run = async () => {
      const id = randomUUID();
      return runOnContainer({
        taskId: id,
        run: { id, key: id },
        skillName: "idna",
        body,
        inputs: {},
        deps: {
          lockfileHash: hashLockfileContents(IDNA_LOCKFILE),
          lockfileContents: IDNA_LOCKFILE,
        },
        networked: false,
        wallClockS: 60,
        image: SKILLS_IMAGE,
        sandbox: recording,
        depsCacheVolumeName,
        ctxHandler: { handle: async () => ok(null) },
        dispatch: async () => {
          const containers = await docker.listContainers({
            all: true,
            filters: { volume: [depsCacheVolumeName] },
          });
          live.push(containers.map((c) => expectDefined(c.Labels[LABEL_ROOT_TASK], "task")));
          return { kind: "send" };
        },
      });
    };
    return { run, populates, live };
  }

  it("a task can write nothing on the venv volume, and passes another worker nothing through it", async () => {
    const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
    try {
      const { run } = idnaRuns(depsCacheVolumeName, WRITE_VENVS_BODY);
      const first = await run();
      assert(first.ok, JSON.stringify(first));
      const { host, entries } = WroteVenvsSchema.parse(first.output);
      expect(first.output).toEqual({
        host,
        entries,
        outcomes: {
          create: "EROFS",
          "create a venv": "EROFS",
          "create a cached wheel": "EROFS",
          "create a module": "EROFS",
          "change a module": "EROFS",
          "change its mode": "EROFS",
          "change its time": "EROFS",
          "replace a package": "EROFS",
          "delete a module": "EROFS",
          remount: "EPERM",
        },
        // No run can cache what it imports, so the install does.
        compiled: true,
      });

      const second = await run();
      assert(second.ok, JSON.stringify(second));
      const other = WroteVenvsSchema.parse(second.output);
      expect(other.host).not.toBe(host);
      expect(other.entries).toBe(entries);
    } finally {
      await docker
        .getVolume(depsCacheVolumeName)
        .remove()
        .catch(() => {});
    }
  }, 180_000);

  it("installs a missing venv in sessions gone before their tasks are sent, and a published one never", async () => {
    const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
    try {
      const { run, populates, live } = idnaRuns(depsCacheVolumeName, IDNA_HOST_BODY);

      // Two workers miss one lockfile at once: each installs and one publishes,
      // unless one is done before the other looks.
      const both = await Promise.all([run(), run()]);
      expect(both).toEqual([
        expect.objectContaining({ ok: true, output: expect.objectContaining({ version: "3.10" }) }),
        expect.objectContaining({ ok: true, output: expect.objectContaining({ version: "3.10" }) }),
      ]);
      const installed = populates.length;
      expect([1, 2]).toContain(installed);

      expect(await run()).toMatchObject({ ok: true, output: { version: "3.10" } });
      expect(populates).toHaveLength(installed);

      // The last hit's: its own worker alone mounts the volume.
      expect(live).toHaveLength(3);
      expect(live.at(-1)).toHaveLength(1);
      // One install on an empty volume is as alone: the session is gone by then.
      const alone = idnaRuns(`${depsCacheVolumeName}-alone`, IDNA_HOST_BODY);
      expect(await alone.run()).toMatchObject({ ok: true });
      expect(alone.populates).toHaveLength(1);
      expect(alone.live).toEqual([[expect.not.stringMatching(alone.populates[0] ?? "")]]);
    } finally {
      for (const name of [depsCacheVolumeName, `${depsCacheVolumeName}-alone`]) {
        await docker
          .getVolume(name)
          .remove()
          .catch(() => {});
      }
    }
  }, 180_000);

  it("the reaper removes a venv a populate session installed", async () => {
    const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
    const lockfile = { hash: hashLockfileContents(IDNA_LOCKFILE), contents: IDNA_LOCKFILE };
    const run = randomUUID();
    try {
      const installed = await runOnContainer({
        taskId: run,
        run: { id: run, key: run },
        skillName: "idna-host",
        body: IDNA_HOST_BODY,
        inputs: {},
        deps: { lockfileHash: lockfile.hash, lockfileContents: lockfile.contents },
        networked: false,
        wallClockS: 60,
        image: SKILLS_IMAGE,
        sandbox,
        depsCacheVolumeName,
        ctxHandler: { handle: async () => ok(null) },
        dispatch: async () => ({ kind: "send" }),
      });
      expect(installed).toMatchObject({ ok: true, output: { version: "3.10" } });

      const reap = (reachableHashes: ReadonlySet<string>) =>
        // `-mtime +-1` holds for any age, so the grace window hides nothing.
        reapSkillVenvs({
          sandbox,
          image: SKILLS_IMAGE,
          depsCacheVolumeName,
          reachableHashes,
          graceDays: -1,
        });
      expect((await reap(new Set([lockfile.hash])))._unsafeUnwrap().reapedHashes).toEqual([]);
      expect((await reap(new Set()))._unsafeUnwrap().reapedHashes).toEqual([
        expect.stringMatching(new RegExp(`^${lockfile.hash}-py3\\.\\d+(-aarch64)?$`)),
      ]);
      // Gone, not only listed.
      expect((await reap(new Set()))._unsafeUnwrap().reapedHashes).toEqual([]);
    } finally {
      await docker
        .getVolume(depsCacheVolumeName)
        .remove()
        .catch(() => {});
    }
  }, 180_000);

  it("the reaper removes a reachable lockfile's venv of another Python or architecture", async () => {
    const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
    const hash = hashLockfileContents(IDNA_LOCKFILE);
    try {
      const session = await sandbox.create({
        taskId: randomUUID(),
        image: SKILLS_IMAGE,
        resourceLimits: DEFAULT_DEPENDENCY_SESSION_LIMITS,
        expiresAt: new Date(Date.now() + 60_000),
        dependencyCache: { volume: depsCacheVolumeName, readOnly: false },
        network: "none",
        dockerSocket: false,
      });
      let own: string;
      let others: string[];
      try {
        const tag = await session.exec(["sh", "-c", PYTHON_ABI_TAG_COMMAND]);
        own = tag.stdout.trim();
        const python = expectDefined(/^py\d+\.\d+/.exec(own)?.[0], own);
        others = [python, `${python}-aarch64`, "py3.0", "py3.0-aarch64"].filter((t) => t !== own);
        const made = await session.exec([
          "mkdir",
          ...[own, ...others].map((t) => `${DEPS_CACHE_VOLUME_TARGET}/${hash}-${t}`),
        ]);
        expect(made.exitCode, made.stderr).toBe(0);
      } finally {
        await sandbox.delete(session);
      }

      const reaped = await reapSkillVenvs({
        sandbox,
        image: SKILLS_IMAGE,
        depsCacheVolumeName,
        reachableHashes: new Set([hash]),
        // `-mtime +-1` holds for any age, so the grace window hides nothing.
        graceDays: -1,
      });

      expect(others).toHaveLength(3);
      expect([...reaped._unsafeUnwrap().reapedHashes].sort()).toEqual(
        others.map((t) => `${hash}-${t}`).sort(),
      );
    } finally {
      await docker
        .getVolume(depsCacheVolumeName)
        .remove()
        .catch(() => {});
    }
  }, 180_000);

  it("a worker behind the egress proxy has it as its one way out", async () => {
    const admitted: EgressSubject[] = [];
    const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
    try {
      await behindEgressProxy(
        ({ origin }) => ({
          audit: {
            begin: async () => "row",
            complete: async () => undefined,
            refused: async () => undefined,
            shadowed: async () => undefined,
          },
          admit: async (subject) => {
            admitted.push(subject);
            return {
              kind: "admitted",
              subject,
              allow: [origin],
              limits: "container_run",
              shadow: false,
              bound: [],
            };
          },
        }),
        async ({ origin, client, containers }) => {
          const run = randomUUID();
          const lockfileContents = [
            `--index-url https://${origin}/simple/`,
            `okpkg==1.0 --hash=sha256:${createHash("sha256").update(OKPKG_WHEEL).digest("hex")}`,
            "",
          ].join("\n");
          const params: RunOnContainerParams = {
            taskId: run,
            run: { id: run, key: run },
            skillName: "ways-out",
            body: WAYS_OUT_BODY,
            inputs: { origin },
            deps: { lockfileHash: hashLockfileContents(lockfileContents), lockfileContents },
            depsCacheVolumeName,
            networked: true,
            wallClockS: 60,
            image: SKILLS_IMAGE,
            sandbox: client,
            egress: containers,
            ctxHandler: { handle: async () => ok(null) },
            dispatch: async () => ({ kind: "send" }),
          };

          const outcome = await runOnContainer(params);
          expect(outcome, JSON.stringify(outcome)).toMatchObject({
            ok: true,
            output: {
              interfaces: ["lo"],
              routes: 0,
              resolves: false,
              connects: false,
              dockerSocket: false,
              uncredentialed: [407, "credential_missing"],
              proxied: [200, "hello"],
            },
          });
          // The install's requests came under its own credential, then the task's.
          expect(new Set(admitted.map((subject) => subject.class))).toEqual(
            new Set(["populate", "run"]),
          );

          // Installed already, it needs no proxy, and another worker finds it so.
          const offline = await runOnContainer({
            ...params,
            body: IMPORT_OKPKG_BODY,
            networked: false,
            egress: { ...containers, healthy: async () => false },
          });
          expect(offline, JSON.stringify(offline)).toMatchObject({
            ok: true,
            output: { version: "1.0" },
          });
        },
      );
    } finally {
      await docker
        .getVolume(depsCacheVolumeName)
        .remove()
        .catch(() => {});
    }
  }, 180_000);

  describe("a register behind the egress proxy", () => {
    const TIP = { skillName: "reaches-out", tipSha: "a".repeat(40) };
    const egressStore = new DrizzleSkillEgressStore();

    /** The proxy with a deployment's own admission and audit, for a skill that declares the upstream. */
    const asDeployed = ({
      origin,
      credentialKey,
    }: {
      origin: string;
      credentialKey: Uint8Array;
    }) => ({
      audit: createEgressAudit({
        runInTx: tx,
        store: egressStore,
        issued: new IssuedSecrets(),
        credentialKey,
      }),
      admit: (subject: EgressSubject) =>
        admitEgress(
          {
            runInTx: tx,
            runs: skillStore,
            registerSessions: egressStore,
            loadPolicy: async () => ({ allow: [origin], tier: "container", bound: [] }),
          },
          subject,
        ),
    });

    /** `checks` as a register runs them: under its session's credentials, in confined sessions. */
    const registering = async (
      { client, containers }: ProxiedSandbox,
      checks: (host: SkillsSessionHost, egress: RegisterEgress) => Promise<void>,
    ) => {
      const host = { sandbox: confinedSandbox(client), image: SKILLS_IMAGE, egress: containers };
      const ran = await withRegisterEgress<null, string>(
        { runInTx: tx, store: egressStore, containers, listenerId: async () => "listener" },
        TIP,
        ({ kind }) => kind,
        async (egress) => {
          await checks(host, egress);
          return ok(null);
        },
      );
      ran._unsafeUnwrap();
    };

    /** What a session of register's reaches directly, and gets for each URL through the proxy. */
    const probe = async (
      host: SkillsSessionHost,
      grant: EgressGrant | undefined,
      urls: ReadonlyArray<string>,
    ) => {
      const probed = await withOneShotSession(
        host,
        {
          name: "probe",
          kind: "skill_code",
          venvsVolume: undefined,
          resourceLimits: DEFAULT_DEPENDENCY_SESSION_LIMITS,
          budgetMs: 60_000,
        },
        undefined,
        (message) => message,
        async (session, { signal }) =>
          (
            await execForReply(session, {
              argv: [RUNTIME_PYTHON, "-c", PROBE_SCRIPT],
              stdin: JSON.stringify(urls),
              schema: ProbeReplySchema,
              timeoutMs: 60_000,
              grant,
              signal,
              label: "the probe",
            })
          ).mapErr(({ message }) => message),
      );
      return probed._unsafeUnwrap();
    };

    /** The requests recorded since the last call, of either class. */
    const takeRows = () =>
      tx(async (trx) => {
        const rows = await trx.select().from(skillEgress);
        await trx.delete(skillEgress);
        return rows.map((row) => ({
          class: row.credentialClass,
          origin: row.origin,
          outcome: row.outcome,
          reason: row.failureReason,
        }));
      });

    it("installs from the package index through it, and has no other way out", async () => {
      const depsCacheVolumeName = `cogmo-skills-test-deps-${randomUUID()}`;
      try {
        await behindEgressProxy(asDeployed, async (proxied) => {
          await registering(proxied, async (host, { installGrant }) => {
            assert(installGrant !== undefined);

            const compiled = await makeSandboxLockfileCompiler({
              ...host,
              egress: proxied.containers,
            }).compile(["idna==3.10"], { grant: installGrant });
            const contents = compiled._unsafeUnwrap();
            expect(contents).toContain("idna==3.10");
            const checked = await makeSandboxCpythonChecks({ ...host, depsCacheVolumeName }).check({
              body: 'import idna\n\nHOST = idna.encode("a.example")\n',
              testBody: null,
              dependencies: ["idna==3.10"],
              lockfile: { hash: hashLockfileContents(contents), contents },
              grant: installGrant,
              signal: undefined,
            });
            expect(checked._unsafeUnwrap().findings).toEqual([]);

            const installed = await takeRows();
            expect(new Set(installed.map((row) => row.class))).toEqual(new Set(["verify_install"]));
            const forwarded = installed.filter((row) => row.outcome === "forwarded");
            expect(new Set(forwarded.map((row) => row.origin))).toEqual(
              new Set(["https://pypi.org", "https://files.pythonhosted.org"]),
            );

            // The host its skill declares is the skill's own, not its install's.
            const reached = await probe(host, installGrant, [`http://${proxied.origin}/`]);
            expect(reached).toEqual({
              interfaces: ["lo"],
              routes: 0,
              direct: false,
              ...AS_TASK,
              answers: [[403, "host_not_allowed"]],
            });
            expect(await takeRows()).toEqual([
              {
                class: "verify_install",
                origin: `http://${proxied.origin}`,
                outcome: "denied",
                reason: "host_not_allowed",
              },
            ]);
          });
          expect(proxied.upstreamConnections()).toBe(0);
        });
      } finally {
        await docker
          .getVolume(depsCacheVolumeName)
          .remove()
          .catch(() => {});
      }
    }, 300_000);

    it("answers its skill's code itself, and refuses the install's credential by then", async () => {
      await behindEgressProxy(asDeployed, async (proxied) => {
        const declared = `https://${proxied.origin}/declared`;
        await registering(proxied, async (host, { installGrant, startCode }) => {
          const codeGrant = (await startCode())._unsafeUnwrap();
          assert(codeGrant !== undefined);

          const imported = await makeSandboxSchemaImporter({
            ...host,
            depsCacheVolumeName: undefined,
          }).importSchemas({
            body: importProbe([declared, "http://undeclared.test/"]),
            lockfile: null,
            resourceLimits: {},
            timeoutMs: 60_000,
            grant: codeGrant,
          });

          expect(imported._unsafeUnwrap().inputs?.properties).toMatchObject({
            reached: {
              default: {
                interfaces: ["lo"],
                routes: 0,
                direct: false,
                ...AS_TASK,
                answers: [
                  [202, "shadowed"],
                  [403, "host_not_allowed"],
                ],
              },
            },
          });
          expect(await takeRows()).toEqual([
            {
              class: "verify_code",
              origin: `https://${proxied.origin}`,
              outcome: "shadowed",
              reason: null,
            },
            {
              class: "verify_code",
              origin: "http://undeclared.test",
              outcome: "denied",
              reason: "host_not_allowed",
            },
          ]);

          const revoked = await probe(host, installGrant, ["http://pypi.org/simple/idna/"]);
          expect(revoked.answers).toEqual([[407, "credential_revoked"]]);
          expect(await takeRows()).toEqual([
            {
              class: "verify_install",
              origin: "http://pypi.org",
              outcome: "denied",
              reason: "credential_revoked",
            },
          ]);
        });
        expect(proxied.upstreamConnections()).toBe(0);
        expect(proxied.resolved()).toEqual([]);
      });
    }, 180_000);

    it("pauses when the proxy stops under a session, which then reaches nothing", async () => {
      const repoRoot = await mkdtemp(join(tmpdir(), "runner-container-repo-"));
      try {
        await behindEgressProxy(asDeployed, async (proxied) => {
          const { containers, client, credentialKey, socketPath } = proxied;
          const skillsRepoPath = await pushedSkill(repoRoot);
          const runner = await SkillRunnerImpl.create({
            releaseVersion: "dev",
            runInTx: tx,
            drafts: deployDrafts(),
            store: skillStore,
            secretsStore: stubSecrets(),
            mcpStore: mockMcpStore(),
            registerSandbox: client,
            containerImage: SKILLS_IMAGE,
            skillsRepoPath,
            egress: createRunEgress({
              socketPath,
              credentialKey,
              issued: new IssuedSecrets(),
              unavailableSecrets: async () => [],
              registerSessions: egressStore,
              listenerId: async () => "listener",
              // It answers the check before the register, and stops once the
              // lockfile compile is about to have its session.
              containers: {
                ...containers,
                session: async () => {
                  const session = await containers.session();
                  await proxied.stopProxy();
                  return session;
                },
              },
            }),
            userTimezone: "UTC",
            defaultRunAs: DEFAULT_RUN_AS,
            ...offlineWasm(wasmRoot),
          });
          try {
            const result = await runner.register({
              branch: "skill/stopped",
              origin: { kind: "owner" },
            });

            assertStatus(result, "rejected");
            expect(result.errors).toEqual([
              "registrar_unavailable: index: the egress proxy does not answer; retry the register",
            ]);
          } finally {
            await runner.shutdown();
          }
          const sessions = await tx((trx) =>
            trx
              .select()
              .from(skillRegisterSessions)
              .where(eq(skillRegisterSessions.skillName, "stopped")),
          );
          expect(sessions.map(({ phase }) => phase)).toEqual(["done"]);

          const reached = await probe(
            { sandbox: client, image: SKILLS_IMAGE, egress: containers },
            containers.grant({ class: "verify_install", registerSessionId: randomUUID() }),
            ["http://pypi.org/", `http://${proxied.origin}/`],
          );
          expect(reached).toEqual({
            interfaces: ["lo"],
            routes: 0,
            direct: false,
            ...AS_TASK,
            answers: [null, null],
          });
          expect(await takeRows()).toEqual([]);
          expect(proxied.upstreamConnections()).toBe(0);
          expect(proxied.resolved()).toEqual([]);
        });
      } finally {
        await rm(repoRoot, { recursive: true, force: true });
      }
    }, 180_000);
  });
});

/** A sandbox behind an egress proxy of its own, and a TLS server that proxy resolves `upstream.test` to. */
interface ProxiedSandbox {
  /** The upstream's `host:port`. */
  origin: string;
  /** How many connections the upstream has had. */
  upstreamConnections(): number;
  /** The hosts the proxy resolved. */
  resolved(): ReadonlyArray<string>;
  socketPath: string;
  credentialKey: Uint8Array;
  client: LocalDockerSandboxClient;
  containers: ContainerEgress;
  stopProxy(): Promise<void>;
}

async function behindEgressProxy(
  rules: (at: {
    origin: string;
    credentialKey: Uint8Array;
  }) => Pick<EgressProxyOptions, "admit" | "audit">,
  use: (proxied: ProxiedSandbox) => Promise<void>,
): Promise<void> {
  // Not under `tmpdir()`: a socket's path has to fit a Unix address.
  const dir = await mkdtemp("/tmp/cogmo-eg-");
  const closers: (() => Promise<void>)[] = [() => rm(dir, { recursive: true, force: true })];
  try {
    const [ca, served] = await Promise.all([
      generateCACertificate({ subject: { commonName: "egress test" } }),
      generateCACertificate({ subject: { commonName: "upstream.test" } }),
    ]);
    const upstream = createServer({ key: served.key, cert: served.cert }, (request, response) =>
      response
        .setHeader("content-type", "text/html")
        .end(PACKAGE_INDEX.get(request.url ?? "") ?? "hello"),
    );
    let connections = 0;
    upstream.on("connection", () => {
      connections += 1;
    });
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    closers.push(async () => void upstream.close());
    const address = upstream.address();
    assert(typeof address === "object" && address !== null);
    const origin = `upstream.test:${address.port}`;

    const credentialKey = new Uint8Array(32).fill(7);
    const socketPath = join(dir, "proxy.sock");
    const resolved: string[] = [];
    const egressProxy = await startEgressProxy({
      ...rules({ origin, credentialKey }),
      socketPath,
      ca,
      upstreamCas: [served.cert],
      credentialKey,
      secrets: async () => new Map(),
      gate: { connections: 20, connectionsPerCredential: 10, unauthenticatedMs: 5_000 },
      tunnel: {
        limits: everyLimits({ responseBytes: 16 * 1024 * 1024, connectionMs: 30_000 }),
        dnsTimeoutMs: 5_000,
        connectTimeoutMs: 5_000,
        resolve: async (host) => {
          resolved.push(host);
          return host === "upstream.test" ? ["127.0.0.1"] : resolve4(host);
        },
        isBlocked: () => false,
      },
    });
    closers.push(() => egressProxy.close());

    const instance = await tx((trx) =>
      insertSandboxInstance(trx, { host: hostname(), pid: process.pid }),
    );
    const socketDir = join(dir, "s");
    const client = await LocalDockerSandboxClient.create({
      volumeNameLock: new InMemoryVolumeNameLock(),
      docker,
      store: agentStore,
      runInTx: tx,
      instanceId: instance.id,
      proxy,
      socketDir,
    });
    closers.push(() => client.shutdown());
    const store = mock<SkillEgressStore>();
    const generation = { generation: 1, secretName: "ca" };
    store.getActiveCa.mockResolvedValue(generation);
    store.listTrustedCas.mockResolvedValue([{ ...generation, status: "active" }]);
    const secretsStore = stubSecrets();
    vi.mocked(secretsStore.getSecret).mockResolvedValue(JSON.stringify(ca));

    await use({
      origin,
      upstreamConnections: () => connections,
      resolved: () => [...resolved],
      socketPath,
      credentialKey,
      client,
      containers: createContainerEgress({
        socketPath,
        credentialKey,
        store,
        bundle: { runInTx: tx, secretsStore, dir: join(socketDir, "egress-ca") },
      }),
      stopProxy: () => egressProxy.close(),
    });
  } finally {
    for (const close of closers.reverse()) await close();
  }
}

/** A skills repo under `root` with the container skill `stopped` pushed for register; its path. */
async function pushedSkill(root: string): Promise<string> {
  const bare = join(root, "skills.git");
  const work = join(root, "work");
  const git = (...args: string[]) => promisify(execFile)("git", args);
  await bootstrapSkillsRepo({ path: bare });
  await migrateSkillsLayout({ runInTx: tx, store: skillStore }, bare);
  await git("clone", "-q", "--branch", "main", bare, work);
  const skill = join(work, "skills/stopped");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), depsManifest("stopped"));
  await writeFile(join(skill, "skill.py"), IDNA_HOST_BODY);
  await writeFile(join(skill, "test_skill.py"), "def test_a():\n    pass\n");
  await writeFile(join(skill, "requirements.lock"), IDNA_LOCKFILE);
  await git("-C", work, "add", ".");
  await git(
    "-C",
    work,
    "-c",
    "user.name=test",
    "-c",
    "user.email=test@cogmo.dev",
    "commit",
    "-qm",
    "stopped",
  );
  await git("-C", work, "push", "-q", "origin", "HEAD:refs/heads/skill/stopped");
  return bare;
}

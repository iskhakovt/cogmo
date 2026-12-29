import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { err, ok } from "neverthrow";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Service } from "../agent/service.js";
import { profiles, users } from "../agent/store/schema.js";
import type { Database, Transactor } from "../db/index.js";
import type { SandboxClient } from "../sandbox/index.js";
import type { SecretsStore } from "../secrets/store/index.js";
import { assertStatus, expectDefined } from "../test/assertions.js";
import { mockFilesService, mockMcpStore } from "../test/factories.js";
import { createTestDatabase, truncateAll } from "../test/pglite.js";
import { deployDrafts } from "../test/skill-drafts.js";
import { offlineWasm } from "../test/skills-fixtures.js";
import type { ContainerEgress } from "./egress/container-egress.js";
import type { RunEgress, RunEgressSession } from "./egress/run-egress.js";
import type { SkillRunAs, SkillRunServices } from "./run-as.js";
import { SkillRunnerImpl, type SkillRunnerOptions } from "./runner.js";
import { DrizzleSkillStore, type SkillRunIdentity } from "./store/index.js";
import { ContainerWorkerPool } from "./worker-container/pool.js";
import type { InvokeParams, InvokeResult } from "./worker-container/worker.js";

type SkillRunnerCtxHttp = NonNullable<SkillRunnerOptions["ctxHttp"]>;

function makeMockFiles(): Service["files"] {
  return mockFilesService();
}

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let store: DrizzleSkillStore;
let wasmRoot: string;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  store = new DrizzleSkillStore();
  wasmRoot = await mkdtemp(join(tmpdir(), "runner-test-wasm-"));
});

afterEach(async () => {
  await truncateAll(db);
});

/** Who a test invocation runs as: real rows, which a run row references. */
let identity: SkillRunIdentity;

beforeEach(async () => {
  const [user] = await db.insert(users).values({}).returning({ id: users.id });
  const [profile] = await db
    .insert(profiles)
    .values({ userId: null, name: "default", basePrompt: "", model: "m", toolSet: [] })
    .returning({ id: profiles.id });
  identity = {
    userId: expectDefined(user, "user").id,
    profileId: expectDefined(profile, "profile").id,
  };
});

/** The audit columns a run row seeded directly records. */
function audit() {
  return { gitSha: "sha-test", runAs: identity };
}

/** Move a seeded `started` run to `dispatched`, as a runtime does before it sends the task. */
async function dispatch(id: string): Promise<void> {
  await tx((trx) =>
    store.transitionToDispatched(trx, { id, deadlineAt: new Date(Date.now() + 90_000) }),
  );
}

afterAll(async () => {
  await close();
  await rm(wasmRoot, { recursive: true, force: true });
});

function makeMockMemory(): SkillRunServices["memory"] {
  const memory = mock<SkillRunServices["memory"]>();
  memory.recall.mockResolvedValue({ memories: [] });
  memory.stageRetain.mockResolvedValue(ok(undefined));
  return memory;
}

/** Owner + default profile; only a scheduled skill writes them to a row. */
const DEFAULT_RUN_AS = {
  userId: "019d0000-0000-7000-8000-0000000000a1",
  profileId: "019d0000-0000-7000-8000-0000000000b1",
};

/** The identity a test invocation runs as, with mock services unless given. */
function runAs(services: Partial<SkillRunServices> = {}): SkillRunAs {
  return {
    ...identity,
    service: {
      memory: services.memory ?? makeMockMemory(),
      files: services.files ?? makeMockFiles(),
    },
  };
}

function makeMockSecrets(map: Record<string, string> = {}): SecretsStore {
  const secrets = mock<SecretsStore>();
  // getSecret is now (tx, name) — see migration to tx-first store methods.
  secrets.getSecret.mockImplementation(async (_tx, name) => map[name]);
  return secrets;
}

async function makeRunner(
  opts: { secretsStore?: SecretsStore; ctxHttp?: SkillRunnerCtxHttp } = {},
) {
  return SkillRunnerImpl.create({
    releaseVersion: "dev",
    store,
    runInTx: tx,
    drafts: deployDrafts(),
    secretsStore: opts.secretsStore ?? makeMockSecrets(),
    mcpStore: mockMcpStore(),
    userTimezone: "UTC",
    defaultRunAs: DEFAULT_RUN_AS,
    ...offlineWasm(wasmRoot),
    ...(opts.ctxHttp && { ctxHttp: opts.ctxHttp }),
  });
}

const ECHO_MANIFEST = `---
name: echo
description: a wasm skill that echoes one int field
tier: wasm
inputs:
  type: object
  properties:
    x:
      type: integer
  required:
    - x
---
`;

const ECHO_BODY = `
async def run(inputs, ctx):
    return {"echo": inputs["x"] + 1}
`;

describe("SkillRunnerImpl", () => {
  it("registers a skill and lists it", async () => {
    const runner = await makeRunner();
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });
    const list = await runner.listAll();
    expect(list).toHaveLength(1);
    expect(list[0]?.name).toBe("echo");
    expect(list[0]?.tier).toBe("wasm");
    expect(list[0]?.riskTier).toBe("auto");
  });

  it("invokes a wasm skill end-to-end (Pyodide load)", async () => {
    const runner = await makeRunner();
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });

    const result = (
      await runner.invoke({ name: "echo", inputs: { x: 7 }, runAs: runAs() })
    )._unsafeUnwrap();
    assertStatus(result, "success");
    expect(result.output).toEqual({ echo: 8 });

    const run = await tx((trx) => store.getRun(trx, result.runId));
    expect(run?.status).toBe("success");
    expect(run?.output).toEqual({ echo: 8 });
    expect(run?.error).toBeNull();
    expect(run?.finishedAt).toBeInstanceOf(Date);
    // Wasm (Pyodide) leaves rusage unset — the host still records
    // wall_clock_ms from the timestamps and writes null for peak memory.
    expect(run?.resourceUsage?.wallClockMs).toBeGreaterThanOrEqual(0);
    expect(run?.resourceUsage?.peakMemoryBytes).toBeNull();
  });

  it("records a ctx.* audit row when the skill calls a host RPC", async () => {
    const memory = makeMockMemory();
    vi.mocked(memory.recall).mockResolvedValue({
      memories: [{ content: "fact", type: "world", metadata: {} }],
    });
    const runner = await makeRunner();

    const manifest = `---
name: with-recall
description: skill that calls ctx.memory.recall
tier: wasm
inputs:
  type: object
  properties: {}
effects:
  - reads_memory
---
`;
    const body = `
async def run(inputs, ctx):
    r = await ctx.memory.recall("hello")
    return {"count": len(r["memories"])}
`;
    await runner.__registerForTests({ name: "with-recall", manifestSource: manifest, body });

    const result = (
      await runner.invoke({
        name: "with-recall",
        inputs: {},
        runAs: runAs({ memory }),
      })
    )._unsafeUnwrap();
    assertStatus(result, "success");
    expect(result.output).toEqual({ count: 1 });

    const calls = await tx((trx) => store.listContextCallsForRun(trx, result.runId));
    expect(calls.map((c) => c.method)).toContain("memory.recall");
    expect(calls.find((c) => c.method === "memory.recall")?.ok).toBe(true);
  });

  it("runs as the invocation's identity, through its scoped services", async () => {
    const memory = makeMockMemory();
    vi.mocked(memory.recall).mockResolvedValue({
      memories: [{ content: "fact", type: "world", metadata: {} }],
    });
    const runner = await makeRunner();
    const manifest = `---
name: whoami
description: skill that reads its user and memory
tier: wasm
inputs:
  type: object
  properties: {}
effects:
  - reads_memory
  - writes_memory
---
`;
    const body = `
async def run(inputs, ctx):
    u = await ctx.user()
    r = await ctx.memory.recall("hello")
    await ctx.memory.remember("seen")
    return {"user": u["id"], "timezone": u["timezone"], "count": len(r["memories"])}
`;
    await runner.__registerForTests({ name: "whoami", manifestSource: manifest, body });

    const result = (
      await runner.invoke({
        name: "whoami",
        inputs: {},
        runAs: runAs({ memory }),
      })
    )._unsafeUnwrap();

    assertStatus(result, "success");
    expect(result.output).toEqual({ user: identity.userId, timezone: "UTC", count: 1 });
    expect(memory.recall).toHaveBeenCalledWith("hello");
    expect(memory.stageRetain).toHaveBeenCalledWith("seen", {
      context: "from skill 'whoami'",
      source: "skill",
      skillName: "whoami",
    });
  });

  it("round-trips ctx.files.{write,read,list} through the Python SDK", async () => {
    const files = makeMockFiles();
    vi.mocked(files.list).mockResolvedValue([
      { path: "notes/draft.md", size: 5, lastModified: new Date("2026-04-01T00:00:00.000Z") },
    ]);
    vi.mocked(files.read).mockResolvedValue(ok("hello"));
    const runner = await makeRunner();

    const manifest = `---
name: with-files
description: skill that touches ctx.files
tier: wasm
inputs:
  type: object
  properties: {}
effects:
  - reads_filesystem
  - writes_filesystem
---
`;
    const body = `
async def run(inputs, ctx):
    await ctx.files.write("notes/draft.md", "hello")
    content = await ctx.files.read("notes/draft.md")
    entries = await ctx.files.list("notes/")
    return {"content": content, "first_path": entries[0]["path"], "size": entries[0]["size"]}
`;
    await runner.__registerForTests({ name: "with-files", manifestSource: manifest, body });

    const result = (
      await runner.invoke({ name: "with-files", inputs: {}, runAs: runAs({ files }) })
    )._unsafeUnwrap();
    assertStatus(result, "success");
    expect(result.output).toEqual({
      content: "hello",
      first_path: "notes/draft.md",
      size: 5,
    });

    expect(files.write).toHaveBeenCalledWith("notes/draft.md", "hello");
    expect(files.read).toHaveBeenCalledWith("notes/draft.md");
    expect(files.list).toHaveBeenCalledWith("notes/");

    const calls = await tx((trx) => store.listContextCallsForRun(trx, result.runId));
    const methods = calls.map((c) => c.method);
    expect(methods).toContain("files.write");
    expect(methods).toContain("files.read");
    expect(methods).toContain("files.list");
  });

  it("sends ctx.http through the network the runner was built with", async () => {
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("reached the live network"));
    try {
      const resolveHost = vi
        .fn<NonNullable<SkillRunnerCtxHttp["resolveHost"]>>()
        .mockResolvedValue([{ address: "104.18.32.7", family: 4 }]);
      const fetchImpl = vi
        .fn<NonNullable<SkillRunnerCtxHttp["fetch"]>>()
        .mockResolvedValue(new Response('{"n": 42}', { status: 200 }));
      const runner = await makeRunner({ ctxHttp: { resolveHost, fetch: fetchImpl } });

      const manifest = `---
name: with-http
description: skill that calls ctx.http.get
tier: wasm
inputs:
  type: object
  properties: {}
network:
  allow:
    - api.example.com
---
`;
      const body = `
import json

async def run(inputs, ctx):
    resp = await ctx.http.get("https://api.example.com/n")
    return {"status": resp["status"], "n": json.loads(resp["body"])["n"]}
`;
      await runner.__registerForTests({ name: "with-http", manifestSource: manifest, body });

      const result = (
        await runner.invoke({ name: "with-http", inputs: {}, runAs: runAs() })
      )._unsafeUnwrap();
      assertStatus(result, "success");
      expect(result.output).toEqual({ status: 200, n: 42 });
      expect(resolveHost).toHaveBeenCalledWith("api.example.com");
      expect(fetchImpl).toHaveBeenCalledWith("https://api.example.com/n", expect.anything());
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
    }
  });

  it("takes only the resolver and fetch from ctxHttp, keeping its own audit binding", async () => {
    const globalFetch = vi
      .spyOn(globalThis, "fetch")
      .mockRejectedValue(new Error("reached the live network"));
    try {
      // A wider object is assignable to the option's type, so anything else
      // it carries reaches the runner at runtime. The handler's audit
      // binding, manifest and the rest must stay the runner's own.
      const network = {
        resolveHost: vi
          .fn<NonNullable<SkillRunnerCtxHttp["resolveHost"]>>()
          .mockResolvedValue([{ address: "104.18.32.7", family: 4 }]),
        fetch: vi
          .fn<NonNullable<SkillRunnerCtxHttp["fetch"]>>()
          .mockResolvedValue(new Response("{}", { status: 200 })),
        recordContextCall: async () => undefined,
      };
      const runner = await makeRunner({ ctxHttp: network });

      const manifest = `---
name: http-audited
description: skill whose ctx.http call must be audited
tier: wasm
inputs:
  type: object
  properties: {}
network:
  allow:
    - api.example.com
---
`;
      const body = `
async def run(inputs, ctx):
    resp = await ctx.http.get("https://api.example.com/n")
    return {"status": resp["status"]}
`;
      await runner.__registerForTests({ name: "http-audited", manifestSource: manifest, body });

      const result = (
        await runner.invoke({ name: "http-audited", inputs: {}, runAs: runAs() })
      )._unsafeUnwrap();
      assertStatus(result, "success");
      const calls = await tx((trx) => store.listContextCallsForRun(trx, result.runId));
      expect(calls.find((c) => c.method === "http.request")?.ok).toBe(true);
      // The audit row proves the runner kept its own binding only if the
      // request also went through the injected network — the two assertions
      // below pin that.
      expect(network.fetch).toHaveBeenCalledWith("https://api.example.com/n", expect.anything());
      expect(globalFetch).not.toHaveBeenCalled();
    } finally {
      globalFetch.mockRestore();
    }
  });

  it("requires both halves of the ctx.http network", () => {
    // A resolver without a fetch would pass the address guard on the fake
    // answer while the global fetch connects wherever the name really points.
    // @ts-expect-error — a half-override must not compile
    const resolverOnly: SkillRunnerOptions["ctxHttp"] = { resolveHost: async () => [] };
    // @ts-expect-error — nor the other half
    const fetchOnly: SkillRunnerOptions["ctxHttp"] = { fetch: async () => new Response() };
    expect([resolverOnly, fetchOnly]).toHaveLength(2);
  });

  it("rejects ctx.files.read when reads_filesystem is not declared", async () => {
    const files = makeMockFiles();
    const runner = await makeRunner();

    const manifest = `---
name: forbidden-read
description: skill that tries ctx.files.read without the effect
tier: wasm
inputs:
  type: object
  properties: {}
---
`;
    const body = `
async def run(inputs, ctx):
    try:
        await ctx.files.read("notes/draft.md")
        return {"reached": True}
    except Exception as e:
        return {"reached": False, "kind": getattr(e, "kind", None)}
`;
    await runner.__registerForTests({ name: "forbidden-read", manifestSource: manifest, body });

    const result = (
      await runner.invoke({
        name: "forbidden-read",
        inputs: {},
        runAs: runAs({ files }),
      })
    )._unsafeUnwrap();
    assertStatus(result, "success");
    expect(result.output).toEqual({ reached: false, kind: "missing_effect" });
    expect(files.read).not.toHaveBeenCalled();
  });

  it("captures a Python exception as status=error", async () => {
    const runner = await makeRunner();
    const body = `
async def run(inputs, ctx):
    raise ValueError("kaboom")
`;
    await runner.__registerForTests({
      name: "boom",
      manifestSource: ECHO_MANIFEST.replace("name: echo", "name: boom"),
      body,
    });

    const result = (
      await runner.invoke({ name: "boom", inputs: { x: 1 }, runAs: runAs() })
    )._unsafeUnwrap();
    assertStatus(result, "error");
    expect(result.error).toContain("kaboom");

    const run = await tx((trx) => store.getRun(trx, result.runId));
    expect(run?.status).toBe("error");
    expect(run?.output).toBeNull();
    expect(run?.error).toContain("kaboom");
    // Error-path coverage of the no-rusage → null coalesce in
    // `runner.invoke`. The wasm Pyodide worker catches the exception and
    // emits a `task_result` without a `rusage` block, identical in shape
    // to the container supervisor-synthesised result (wall-clock kill,
    // SIGKILL, watchdog). A regression that swapped `?? null` for `?? 0`
    // would silently corrupt the operator-visible peak-memory column on
    // every failed run.
    expect(run?.resourceUsage?.wallClockMs).toBeGreaterThanOrEqual(0);
    expect(run?.resourceUsage?.peakMemoryBytes).toBeNull();
  });

  it("rejects bad inputs before spawning the worker", async () => {
    const runner = await makeRunner();
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });

    const rejected = await runner.invoke({
      name: "echo",
      inputs: { x: "not-an-int" },
      runAs: runAs(),
    });
    expect(rejected._unsafeUnwrapErr()).toEqual({
      kind: "invalid_inputs",
      name: "echo",
      issues: [expect.stringContaining("/x")],
    });

    // No skill_runs row created — the validator runs before insertRun.
    const run = await db.query.skillRuns.findFirst();
    expect(run).toBeUndefined();
  });

  it("rejects an unknown skill name", async () => {
    const runner = await makeRunner();
    const rejected = await runner.invoke({ name: "missing", inputs: {}, runAs: runAs() });
    expect(rejected._unsafeUnwrapErr()).toEqual({ kind: "not_found", name: "missing" });
  });

  it("rejects a disabled skill", async () => {
    const runner = await makeRunner();
    const row = await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });
    await tx((trx) => store.disableSkill(trx, row.id));

    const rejected = await runner.invoke({ name: "echo", inputs: { x: 1 }, runAs: runAs() });
    expect(rejected._unsafeUnwrapErr()).toEqual({ kind: "disabled", name: "echo" });
  });

  it("public register without skillsRepoPath throws clear config error", async () => {
    const runner = await makeRunner();
    await expect(runner.register({ branch: "x", origin: { kind: "owner" } })).rejects.toThrow(
      /skillsRepoPath not configured/,
    );
    await expect(
      runner.approveDeploy({ pendingId: "x", origin: { kind: "owner" } }),
    ).rejects.toThrow(/skillsRepoPath not configured/);
  });

  it("__registerForTests rejects when manifest.name != params.name", async () => {
    const runner = await makeRunner();
    await expect(
      runner.__registerForTests({
        name: "different",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      }),
    ).rejects.toThrow(/manifest.name/);
  });

  it("rejects tier:container when no sandbox is configured", async () => {
    // Runner constructed without `sandbox` — container invocation must fail
    // fast with a clear error rather than silently no-op or hang.
    const runner = await makeRunner();
    const containerManifest = `---
name: container-skill
description: a container-tier skill
tier: container
inputs:
  type: object
  properties: {}
---
`;
    await runner.__registerForTests({
      name: "container-skill",
      manifestSource: containerManifest,
      body: ECHO_BODY,
    });
    const rejected = await runner.invoke({ name: "container-skill", inputs: {}, runAs: runAs() });
    expect(rejected._unsafeUnwrapErr()).toEqual({
      kind: "sandbox_unavailable",
      name: "container-skill",
    });
  });

  it("rejects a wasm invoke whose packages are unavailable with no run row, so a keyed retry runs the skill", async () => {
    const lockfileContents = `idna==3.10 --hash=sha256:${"0".repeat(64)}\n`;
    const resolvePackages = vi
      .fn<NonNullable<SkillRunnerOptions["wasm"]["resolvePackages"]>>()
      .mockResolvedValueOnce(
        err({ kind: "network_failed", spec: "idna==3.10", message: "offline" }),
      )
      .mockResolvedValueOnce(ok({ builtins: [], wheelDir: null }))
      .mockResolvedValue(err({ kind: "prefetch_failed", message: "cdn down" }));
    const offline = offlineWasm(wasmRoot);
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      store,
      runInTx: tx,
      drafts: deployDrafts(),
      secretsStore: makeMockSecrets(),
      mcpStore: mockMcpStore(),
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      ...offline,
      wasm: { ...offline.wasm, resolvePackages },
    });
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
      lockfileContents,
    });
    const keyed = {
      name: "echo",
      inputs: { x: 1 },
      idempotencyKey: "skill-cron:echo:packages-down",
      runAs: runAs(),
    };

    const rejected = await runner.invoke(keyed);

    expect(rejected._unsafeUnwrapErr()).toEqual({
      kind: "wasm_packages_unavailable",
      name: "echo",
      error: { kind: "network_failed", spec: "idna==3.10", message: "offline" },
    });
    expect(
      await tx((trx) => store.getRunByIdempotencyKey(trx, keyed.idempotencyKey)),
    ).toBeUndefined();

    const retried = (await runner.invoke(keyed))._unsafeUnwrap();
    assertStatus(retried, "success");
    expect(retried.output).toEqual({ echo: 2 });

    // A replay of the settled run needs no packages, so their loss refuses nothing.
    expect((await runner.invoke(keyed))._unsafeUnwrap()).toEqual(retried);
    expect(resolvePackages).toHaveBeenCalledTimes(2);
  });

  it("fills the runtime's pydantic for a wasm skill that imports it, and refuses the run when it cannot", async () => {
    // `offlineWasm`'s fetch throws, so the empty package cache cannot be filled.
    const runner = await makeRunner();
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: "import pydantic\n\nasync def run(inputs, ctx):\n    return pydantic.VERSION\n",
    });

    const rejected = await runner.invoke({ name: "echo", inputs: { x: 1 }, runAs: runAs() });

    expect(rejected._unsafeUnwrapErr()).toMatchObject({
      kind: "wasm_packages_unavailable",
      name: "echo",
      error: { kind: "prefetch_failed" },
    });
  });

  it("two sequential invokes succeed independently (no shared state)", async () => {
    const runner = await makeRunner();
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });
    const a = (
      await runner.invoke({ name: "echo", inputs: { x: 1 }, runAs: runAs() })
    )._unsafeUnwrap();
    const b = (
      await runner.invoke({ name: "echo", inputs: { x: 2 }, runAs: runAs() })
    )._unsafeUnwrap();
    assertStatus(a, "success");
    assertStatus(b, "success");
    expect(a.output).toEqual({ echo: 2 });
    expect(b.output).toEqual({ echo: 3 });
    expect(a.runId).not.toBe(b.runId);
  });

  it("trigger=cron records correctly on the run row", async () => {
    const runner = await makeRunner();
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });
    const result = (
      await runner.invoke({
        name: "echo",
        inputs: { x: 1 },
        trigger: "cron",
        runAs: runAs(),
      })
    )._unsafeUnwrap();
    const run = await tx((trx) => store.getRun(trx, result.runId));
    expect(run?.trigger).toBe("cron");
  });

  it("rollback / register / approveDeploy require skillsRepoPath", async () => {
    const runner = await makeRunner();
    await expect(runner.register({ branch: "x", origin: { kind: "owner" } })).rejects.toThrow(
      /skillsRepoPath/,
    );
    await expect(
      runner.approveDeploy({ pendingId: "x", origin: { kind: "owner" } }),
    ).rejects.toThrow(/skillsRepoPath/);
    await expect(
      runner.rollback({ name: "x", toGitSha: "y", origin: { kind: "owner" } }),
    ).rejects.toThrow(/skillsRepoPath/);
    // denyDeploy + deregister are pure DB updates — no git access needed.
    // Both report a missing target as a value.
    const unknownId = "00000000-0000-0000-0000-000000000000";
    expect(await runner.denyDeploy({ pendingId: unknownId })).toEqual(
      err({ kind: "not_found", pendingId: unknownId }),
    );
    const dereg = await runner.deregister({ name: "x" });
    expect(dereg).toEqual({ kind: "rejected", name: "x", reason: "not_found" });
  });

  it("list excludes disabled skills", async () => {
    const runner = await makeRunner();
    const a = await runner.__registerForTests({
      name: "alpha",
      manifestSource: ECHO_MANIFEST.replace("name: echo", "name: alpha"),
      body: ECHO_BODY,
    });
    await runner.__registerForTests({
      name: "beta",
      manifestSource: ECHO_MANIFEST.replace("name: echo", "name: beta"),
      body: ECHO_BODY,
    });
    await tx((trx) => store.disableSkill(trx, a.id));
    const enabled = (await runner.listAll()).filter((s) => !s.disabled);
    expect(enabled.map((s) => s.name)).toEqual(["beta"]);
  });

  it("enable re-activates a deregistered skill (round-trip)", async () => {
    const runner = await makeRunner();
    const row = await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });
    expect(await runner.deregister({ name: "echo" })).toEqual({
      kind: "deregistered",
      name: "echo",
    });
    expect((await runner.listAll()).find((s) => s.name === "echo")?.disabled).toBe(true);

    const result = await runner.enable({ name: "echo", origin: { kind: "owner" } });
    expect(result).toEqual({ kind: "enabled", name: "echo", gitSha: row.gitSha, schedule: null });
    expect((await runner.listAll()).find((s) => s.name === "echo")?.disabled).toBe(false);
  });

  it("enable on an already-enabled skill is idempotent", async () => {
    const runner = await makeRunner();
    const row = await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });
    const result = await runner.enable({ name: "echo", origin: { kind: "owner" } });
    expect(result).toEqual({ kind: "already_enabled", name: "echo", gitSha: row.gitSha });
  });

  it("enable rejects an unknown skill name", async () => {
    const runner = await makeRunner();
    const result = await runner.enable({ name: "nope", origin: { kind: "owner" } });
    expect(result).toEqual({ kind: "rejected", name: "nope", reason: "not_found" });
  });

  it("enable refuses when the current sha was never live (approval-gate guard)", async () => {
    // Simulate a denied first deploy: insert a disabled skill row + a single
    // skill_deploys row with status='denied' at the same sha. /enable would
    // otherwise smuggle un-approved code past the approval gate.
    const runner = await makeRunner();
    const sha = "feedfacefeedfacefeedfacefeedfacefeedface";
    const row = await tx((trx) =>
      store.insertSkill(trx, {
        name: "denied-skill",
        tier: "wasm",
        riskTier: "approve",
        effects: [],
        schedule: null,
        scheduleNextRunAt: null,
        scheduleRunAs: null,
        gitSha: sha,
        lockfileHash: null,
        inputs: { type: "object", properties: {} },
        outputs: null,
      }),
    );
    await tx((trx) => store.disableSkill(trx, row.id));
    await tx((trx) =>
      store.insertDeploy(trx, {
        skillId: row.id,
        gitSha: sha,
        priorGitSha: null,
        riskTier: "approve",
        status: "denied",
        classifierLog: {
          classifier_version: "test",
          risk_tier: "approve",
          declared_effects: [],
          detected_effects: [],
          declared_secrets: [],
          declared_dependencies: [],
          validation_errors: [],
          reasons: [],
          declared_network: null,
          toolchain_version: null,
          suppressions: [],
          tests: null,
        },
        schemas: { inputs: { type: "object", properties: {} }, outputs: null },
        resolvedAt: new Date(),
      }),
    );

    const result = await runner.enable({ name: "denied-skill", origin: { kind: "owner" } });
    expect(result).toEqual({
      kind: "rejected",
      name: "denied-skill",
      reason: "no_live_deploy",
    });
    // Row still disabled — guard didn't accidentally flip it.
    expect((await runner.listAll()).find((s) => s.name === "denied-skill")?.disabled).toBe(true);
  });

  it("listAll includes disabled skills (sorted by name)", async () => {
    const runner = await makeRunner();
    const a = await runner.__registerForTests({
      name: "alpha",
      manifestSource: ECHO_MANIFEST.replace("name: echo", "name: alpha"),
      body: ECHO_BODY,
    });
    await runner.__registerForTests({
      name: "beta",
      manifestSource: ECHO_MANIFEST.replace("name: echo", "name: beta"),
      body: ECHO_BODY,
    });
    await tx((trx) => store.disableSkill(trx, a.id));
    const list = await runner.listAll();
    expect(list.map((s) => ({ name: s.name, disabled: s.disabled }))).toEqual([
      { name: "alpha", disabled: true },
      { name: "beta", disabled: false },
    ]);
  });

  it("invoke without prior register fails with the right error", async () => {
    const runner = await makeRunner();
    // Insert a skill row directly via the store, bypassing the runner's
    // source cache. Invoke should fail with "no source for skill" instead
    // of crashing — proves the cache miss path is handled.
    await tx((trx) =>
      store.insertSkill(trx, {
        name: "ghost",
        tier: "wasm",
        riskTier: "auto",
        effects: [],
        schedule: null,
        scheduleNextRunAt: null,
        scheduleRunAs: null,
        gitSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
        lockfileHash: null,
        inputs: { type: "object", properties: {} },
        outputs: null,
      }),
    );
    await expect(runner.invoke({ name: "ghost", inputs: {}, runAs: runAs() })).rejects.toThrow(
      /no source/,
    );
  });

  it("input validator caches per skill (re-invoke doesn't recompile)", async () => {
    // Smoke test: 5 invokes of the same skill should not fail despite the
    // ajv cache pattern. Real cache-instrumentation lives in the impl;
    // this is a regression catcher.
    const runner = await makeRunner();
    await runner.__registerForTests({
      name: "echo",
      manifestSource: ECHO_MANIFEST,
      body: ECHO_BODY,
    });
    const results = await Promise.all(
      [1, 2, 3, 4, 5].map((x) => runner.invoke({ name: "echo", inputs: { x }, runAs: runAs() })),
    );
    expect(results.every((r) => r._unsafeUnwrap().status === "success")).toBe(true);
  });

  describe("idempotency key + recovery_point replay", () => {
    it("first call with idempotencyKey runs end-to-end and finishes the row", async () => {
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });

      const result = (
        await runner.invoke({
          name: "echo",
          inputs: { x: 10 },
          idempotencyKey: "skill-cron:echo:t1",
          runAs: runAs(),
        })
      )._unsafeUnwrap();
      assertStatus(result, "success");
      expect(result.output).toEqual({ echo: 11 });

      const run = await tx((trx) => store.getRun(trx, result.runId));
      expect(run?.recoveryPoint).toBe("finished");
      expect(run?.status).toBe("success");
      expect(run?.idempotencyKey).toBe("skill-cron:echo:t1");
    });

    it("hands ctx.run() the invocation's key, or the run id when it has none", async () => {
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: "async def run(inputs, ctx):\n    return ctx.run()\n",
      });

      const keyed = (
        await runner.invoke({
          name: "echo",
          inputs: { x: 1 },
          idempotencyKey: "skill-cron:echo:t-key",
          runAs: runAs(),
        })
      )._unsafeUnwrap();
      const unkeyed = (
        await runner.invoke({ name: "echo", inputs: { x: 1 }, runAs: runAs() })
      )._unsafeUnwrap();

      assertStatus(keyed, "success");
      expect(keyed.output).toEqual({ id: keyed.runId, key: "skill-cron:echo:t-key" });
      assertStatus(unkeyed, "success");
      expect(unkeyed.output).toEqual({ id: unkeyed.runId, key: unkeyed.runId });
    });

    it("second call with same key returns the cached terminal result WITHOUT re-executing the skill", async () => {
      // Sentinel: each Pyodide invocation increments x → echoes x+1. If
      // the skill ran twice for the same key, the second result would be
      // produced by a second worker (same output for this skill, but the
      // PROOF is no second `skill_runs` row gets inserted and the runId
      // is identical to the first call).
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });

      const first = (
        await runner.invoke({
          name: "echo",
          inputs: { x: 7 },
          idempotencyKey: "skill-cron:echo:replay-key",
          runAs: runAs(),
        })
      )._unsafeUnwrap();
      const second = (
        await runner.invoke({
          name: "echo",
          inputs: { x: 7 },
          idempotencyKey: "skill-cron:echo:replay-key",
          runAs: runAs(),
        })
      )._unsafeUnwrap();

      // Same runId proves we recovered the row instead of inserting a new
      // one. Same output proves the cached result was returned. No way
      // for these two to match by coincidence — runId is a per-row UUID.
      expect(second.runId).toBe(first.runId);
      assertStatus(second, "success");
      expect(second.output).toEqual({ echo: 8 });
    });

    it("recovered row with recovery_point='executed' replays only finalize, not execute", async () => {
      // Simulate a persist-failure scenario: directly seed a row in
      // recovery_point='executed' state with stored output, then call
      // runner.invoke with the same key. The runner should skip the
      // execute branch entirely (no Pyodide spin-up — proved by the
      // assertion that the run finishes much faster than a cold wasm
      // start would take, plus the output is what we seeded, not what
      // Pyodide would produce with these inputs).
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });
      const skill = await tx((trx) => store.getSkillByName(trx, "echo"));
      const { row } = await tx((trx) =>
        store.startOrRecoverRun(trx, {
          ...audit(),
          skillId: skill?.id ?? "",
          trigger: "cron",
          inputs: { x: 100 },
          idempotencyKey: "skill-cron:echo:executed-replay",
        }),
      );
      // Seed a different output than Pyodide would produce. If the
      // runner re-executed, it'd return {echo: 101}; the seeded value
      // returns {echo: 999} which proves no re-execution.
      await dispatch(row.id);
      await tx((trx) =>
        store.transitionToExecuted(trx, {
          id: row.id,
          outcome: { kind: "output", output: { echo: 999 } },
          resourceUsage: { wallClockMs: 5, peakMemoryBytes: 1024 },
          finishedAt: new Date(),
        }),
      );

      const result = (
        await runner.invoke({
          name: "echo",
          inputs: { x: 100 },
          idempotencyKey: "skill-cron:echo:executed-replay",
          runAs: runAs(),
        })
      )._unsafeUnwrap();
      expect(result.runId).toBe(row.id);
      assertStatus(result, "success");
      expect(result.output).toEqual({ echo: 999 });
      // The row finalized.
      const reloaded = await tx((trx) => store.getRun(trx, row.id));
      expect(reloaded?.recoveryPoint).toBe("finished");
      expect(reloaded?.status).toBe("success");
    });

    it("throws on an empty idempotency key, before reading the skill", async () => {
      const runner = await makeRunner();
      await expect(
        runner.invoke({ name: "missing", inputs: {}, idempotencyKey: "", runAs: runAs() }),
      ).rejects.toThrow(/idempotencyKey must be non-empty/);
    });

    it("writes no row for an attempt whose signal aborted before its run starts", async () => {
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });
      const cancel = new AbortController();
      cancel.abort(new Error("activity cancelled"));

      await expect(
        runner.invoke({
          name: "echo",
          inputs: { x: 1 },
          idempotencyKey: "skill-cron:echo:aborted",
          runAs: runAs(),
          signal: cancel.signal,
        }),
      ).rejects.toThrow(/activity cancelled/);
      expect(
        await tx((trx) => store.getRunByIdempotencyKey(trx, "skill-cron:echo:aborted")),
      ).toBeUndefined();
    });

    it("recovered row with recovery_point='started' is rejected as inflight", async () => {
      // Row in `recovery_point='started'` can mean either (a) a prior
      // attempt crashed mid-execute, or (b) another worker is currently
      // executing this same key. The runner can't tell those apart from
      // the row alone — both refuse re-execution with the same rejection.
      // This test seeds the row directly via
      // `startOrRecoverRun` (no real execute), which is the test
      // equivalent of either scenario.
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });
      const skill = await tx((trx) => store.getSkillByName(trx, "echo"));
      const { row } = await tx((trx) =>
        store.startOrRecoverRun(trx, {
          ...audit(),
          skillId: skill?.id ?? "",
          trigger: "cron",
          inputs: { x: 1 },
          idempotencyKey: "skill-cron:echo:inflight",
        }),
      );

      const rejected = await runner.invoke({
        name: "echo",
        inputs: { x: 1 },
        idempotencyKey: "skill-cron:echo:inflight",
        runAs: runAs(),
      });
      expect(rejected._unsafeUnwrapErr()).toEqual({
        kind: "inflight",
        name: "echo",
        runId: row.id,
      });

      // Row stays as-is — operator inspects and decides.
      const reloaded = await tx((trx) => store.getRun(trx, row.id));
      expect(reloaded?.recoveryPoint).toBe("started");
    });

    it("recovered row at dispatched is rejected as inflight", async () => {
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });
      const skill = expectDefined(await tx((trx) => store.getSkillByName(trx, "echo")), "echo");
      const key = "skill-cron:echo:dispatched";
      const { row } = await tx((trx) =>
        store.startOrRecoverRun(trx, {
          ...audit(),
          skillId: skill.id,
          trigger: "cron",
          inputs: { x: 1 },
          idempotencyKey: key,
        }),
      );
      await dispatch(row.id);

      const rejected = await runner.invoke({
        name: "echo",
        inputs: { x: 1 },
        idempotencyKey: key,
        runAs: runAs(),
      });

      expect(rejected._unsafeUnwrapErr()).toEqual({
        kind: "inflight",
        name: "echo",
        runId: row.id,
      });
    });

    it("a keyed retry of a run the sweeper finished replays the sweeper's error", async () => {
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });
      const skill = expectDefined(await tx((trx) => store.getSkillByName(trx, "echo")), "echo");
      const key = "skill-cron:echo:swept";
      const { row } = await tx((trx) =>
        store.startOrRecoverRun(trx, {
          ...audit(),
          skillId: skill.id,
          trigger: "cron",
          inputs: { x: 1 },
          idempotencyKey: key,
        }),
      );
      await dispatch(row.id);
      const now = new Date(Date.now() + 120_000);
      const cutoffs = { createdBefore: now, deadlineBefore: now };
      await tx((trx) =>
        store.sweepRun(trx, {
          run: { id: row.id, stuckAt: "dispatched", createdAt: row.createdAt },
          cutoffs,
          message: "lost",
          resourceUsage: { wallClockMs: 1, peakMemoryBytes: null },
          finishedAt: now,
        }),
      );

      const replayed = await runner.invoke({
        name: "echo",
        inputs: { x: 1 },
        idempotencyKey: key,
        runAs: runAs(),
      });

      expect(replayed._unsafeUnwrap()).toEqual({
        runId: row.id,
        status: "error",
        errorKind: "result_lost",
        error: "lost",
      });
    });

    it("records the skill's sha, the run-as and the dispatch deadline on the run row", async () => {
      const runner = await makeRunner();
      await runner.__registerForTests({
        name: "echo",
        manifestSource: ECHO_MANIFEST,
        body: ECHO_BODY,
      });
      const skill = expectDefined(await tx((trx) => store.getSkillByName(trx, "echo")), "echo");

      const result = (
        await runner.invoke({ name: "echo", inputs: { x: 1 }, runAs: runAs() })
      )._unsafeUnwrap();

      const row = expectDefined(await tx((trx) => store.getRun(trx, result.runId)), "run");
      expect(row).toMatchObject({
        status: "success",
        gitSha: skill.gitSha,
        runAsUserId: identity.userId,
        runAsProfileId: identity.profileId,
        shadow: false,
        errorKind: null,
      });
      expect(row.deadlineAt).toBeInstanceOf(Date);
    });
  });
});

describe("UTF-8 / non-ASCII body — locks the JSON-as-Python-literal contract", () => {
  it("a skill body containing emoji and non-BMP chars round-trips through Pyodide", async () => {
    const runner = await makeRunner();
    // Body intentionally contains: emoji (non-BMP — surrogate pair),
    // accented Latin, CJK, an embedded backslash, and a newline literal.
    // If the body-inlining encoder ever drifts (e.g. someone swaps the JSON
    // encoder for one that emits `\/` or trims surrogate pairs), this test
    // catches it before the bug reaches a real skill.
    const body = `
async def run(inputs, ctx):
    return {"emoji": "\\U0001F600", "accented": "café", "cjk": "日本語", "back": "a\\\\b"}
`;
    await runner.__registerForTests({
      name: "unicode",
      manifestSource: ECHO_MANIFEST.replace("name: echo", "name: unicode"),
      body,
    });
    const r = (
      await runner.invoke({ name: "unicode", inputs: { x: 1 }, runAs: runAs() })
    )._unsafeUnwrap();
    assertStatus(r, "success");
    expect(r.output).toEqual({
      emoji: "😀",
      accented: "café",
      cjk: "日本語",
      back: "a\\b",
    });
  });
});

// Race + lifecycle invariants for the lazy container pool. Spies on
// `ContainerWorkerPool.create` (named import is bound to the module's
// class object, so the spy propagates to warm-pool.ts's call site
// without further plumbing) so we can control timing without
// spinning up real containers.
const CONTAINER_MANIFEST = `---
name: container-test
description: container test skill
tier: container
inputs:
  type: object
  properties: {}
---
`;
const CONTAINER_BODY = `
def main(inputs, ctx):
    return {"ok": True}
`;

describe("SkillRunnerImpl with the egress proxy", () => {
  /** A runner behind the proxy, with a container skill `container-test` registered. */
  async function containerRunner(
    sandbox: SandboxClient,
    containers: ContainerEgress,
    resources: string,
  ) {
    const egress = mock<RunEgress>({ containers });
    egress.open.mockReturnValue(mock<RunEgressSession>());
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      store,
      runInTx: tx,
      drafts: deployDrafts(),
      secretsStore: makeMockSecrets(),
      mcpStore: mockMcpStore(),
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      ...offlineWasm(wasmRoot),
      sandbox,
      egress,
    });
    await runner.__registerForTests({
      name: "container-test",
      manifestSource: CONTAINER_MANIFEST.replace("inputs:", `${resources}inputs:`),
      body: CONTAINER_BODY,
    });
    return runner;
  }

  const CONTAINERS = [
    ["the pool", ""],
    ["a one-shot worker", "resources:\n  memory_mb: 1024\n"],
  ] as const;

  it.each(CONTAINERS)(
    "ends a run for %s before dispatch while there is no CA",
    async (_name, resources) => {
      const sandbox = mock<SandboxClient>();
      const containers = mock<ContainerEgress>();
      containers.activeCaGeneration.mockResolvedValue(null);
      containers.session.mockResolvedValue(err({ kind: "no_active_ca" }));
      const runner = await containerRunner(sandbox, containers, resources);

      const result = (
        await runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() })
      )._unsafeUnwrap();

      const run = expectDefined(await tx((trx) => store.getRun(trx, result.runId)), "run");
      expect(run).toMatchObject({ status: "error", errorKind: "egress_unavailable" });
      expect(run.error).toMatch(/no CA yet.*\(no skill code ran\)/);
      expect(sandbox.create).not.toHaveBeenCalled();
    },
  );

  it.each(CONTAINERS)("gives %s's container no network", async (_name, resources) => {
    const sandbox = mock<SandboxClient>();
    sandbox.create.mockRejectedValue(new Error("no containers here"));
    const containers = mock<ContainerEgress>();
    containers.activeCaGeneration.mockResolvedValue(1);
    containers.session.mockResolvedValue(
      ok({
        egressSocket: { targetPath: "/egress/proxy.sock", caBundlePath: "/ca.pem" },
        env: {},
        caGeneration: 1,
      }),
    );
    const runner = await containerRunner(sandbox, containers, resources);

    await runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }).catch(() => {});

    expect(sandbox.create).toHaveBeenCalled();
    for (const [spec] of sandbox.create.mock.calls) {
      expect(spec).toMatchObject({
        network: "none",
        egressSocket: { targetPath: "/egress/proxy.sock" },
      });
    }
  });
});

describe("SkillRunnerImpl container pool lifecycle", () => {
  let createSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    createSpy = vi.spyOn(ContainerWorkerPool, "create");
  });
  afterEach(() => {
    createSpy.mockRestore();
  });

  function makeFakePool() {
    return {
      // A pool sends the task after its gate passes, as a worker does.
      invoke: vi.fn(async (params: InvokeParams): Promise<InvokeResult> => {
        await params.dispatch();
        return { ok: true, output: { x: 7 }, workerReusable: true };
      }),
      dispose: vi.fn(async () => undefined),
    } as unknown as ContainerWorkerPool;
  }

  async function makeContainerRunner() {
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      store,
      runInTx: tx,
      drafts: deployDrafts(),
      secretsStore: makeMockSecrets(),
      mcpStore: mockMcpStore(),
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      ...offlineWasm(wasmRoot),
      sandbox: mock<SandboxClient>(),
    });
    await runner.__registerForTests({
      name: "container-test",
      manifestSource: CONTAINER_MANIFEST,
      body: CONTAINER_BODY,
    });
    return runner;
  }

  it("dedupes concurrent first-callers — one ContainerWorkerPool.create across N parallel invokes", async () => {
    const fakePool = makeFakePool();
    let resolveCreate: (p: ContainerWorkerPool) => void = () => {};
    createSpy.mockImplementation(
      () => new Promise<ContainerWorkerPool>((r) => (resolveCreate = r)),
    );
    const runner = await makeContainerRunner();

    // Three invokes fire before the pool finishes constructing — all
    // three should queue behind one in-flight pool start.
    const pending = [
      runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }),
      runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }),
      runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }),
    ];
    // Drain microtasks so each invoke reaches `LazyWarmPool.ensure`.
    await new Promise<void>((r) => setImmediate(r));

    expect(createSpy).toHaveBeenCalledTimes(1);

    resolveCreate(fakePool);
    const results = await Promise.all(pending);

    expect(createSpy).toHaveBeenCalledTimes(1);
    expect(fakePool.invoke).toHaveBeenCalledTimes(3);
    for (const r of results) {
      expect(r._unsafeUnwrap().status).toBe("success");
    }
  });

  it("clears a failed pool start — next invoke retries with a fresh create", async () => {
    const fakePool = makeFakePool();
    createSpy
      .mockRejectedValueOnce(new Error("sandbox unreachable"))
      .mockResolvedValueOnce(fakePool);
    const runner = await makeContainerRunner();

    // First invoke throws because pool create rejects.
    await expect(
      runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }),
    ).rejects.toThrow(/sandbox unreachable/);

    // Second invoke triggers a fresh create — pool resolves and the
    // skill runs through normally. Pins the "no permanent poisoning"
    // contract.
    const ok = (
      await runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() })
    )._unsafeUnwrap();
    assertStatus(ok, "success");
    expect(createSpy).toHaveBeenCalledTimes(2);
    expect(fakePool.invoke).toHaveBeenCalledTimes(1);
  });

  it("a pool that fails to start writes no run row, so a keyed retry runs the skill", async () => {
    const fakePool = makeFakePool();
    createSpy
      .mockRejectedValueOnce(new Error("sandbox unreachable"))
      .mockResolvedValueOnce(fakePool);
    const runner = await makeContainerRunner();
    const keyed = {
      name: "container-test",
      inputs: {},
      idempotencyKey: "skill-cron:container:retry",
      runAs: runAs(),
    };

    await expect(runner.invoke(keyed)).rejects.toThrow(/sandbox unreachable/);
    expect(await db.query.skillRuns.findFirst()).toBeUndefined();

    const retried = (await runner.invoke(keyed))._unsafeUnwrap();
    assertStatus(retried, "success");
    expect(fakePool.invoke).toHaveBeenCalledTimes(1);
  });

  it("a finished keyed run replays its cached result without starting a pool", async () => {
    createSpy.mockRejectedValue(new Error("sandbox unreachable"));
    const runner = await makeContainerRunner();
    const keyed = {
      name: "container-test",
      inputs: {},
      idempotencyKey: "skill-cron:container:replay",
      runAs: runAs(),
    };
    const skill = expectDefined(
      await tx((trx) => store.getSkillByName(trx, "container-test")),
      "container-test skill",
    );
    const { row } = await tx((trx) =>
      store.startOrRecoverRun(trx, {
        ...audit(),
        skillId: skill.id,
        trigger: "cron",
        inputs: {},
        idempotencyKey: keyed.idempotencyKey,
      }),
    );
    await dispatch(row.id);
    await tx((trx) =>
      store.transitionToExecuted(trx, {
        id: row.id,
        outcome: { kind: "output", output: { x: 7 } },
        resourceUsage: { wallClockMs: 5, peakMemoryBytes: null },
        finishedAt: new Date(),
      }),
    );
    await tx((trx) =>
      store.transitionToFinished(trx, {
        id: row.id,
        verdict: { status: "success", output: { x: 7 } },
      }),
    );
    const cached = { runId: row.id, status: "success", output: { x: 7 } };

    expect((await runner.invoke(keyed))._unsafeUnwrap()).toMatchObject(cached);
    await runner.shutdown();
    expect((await runner.invoke(keyed))._unsafeUnwrap()).toMatchObject(cached);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("a pool result with ok:false finishes the run as an error", async () => {
    const fakePool = makeFakePool();
    vi.mocked(fakePool.invoke).mockImplementationOnce(async (params) => {
      await params.dispatch();
      return {
        ok: false,
        errorKind: "runtime_unavailable",
        error: "worker_crashed",
        workerReusable: false,
      };
    });
    createSpy.mockResolvedValueOnce(fakePool);
    const runner = await makeContainerRunner();

    const result = (
      await runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() })
    )._unsafeUnwrap();

    assertStatus(result, "error");
    const run = await db.query.skillRuns.findFirst();
    expect(run?.status).toBe("error");
    expect(run?.error).toBe("worker_crashed");
    expect(run?.errorKind).toBe("runtime_unavailable");
    expect(run?.recoveryPoint).toBe("finished");
  });

  it("a pool that cannot take the task finishes the run before its dispatch", async () => {
    const fakePool = makeFakePool();
    vi.mocked(fakePool.invoke).mockResolvedValueOnce({
      ok: false,
      errorKind: "runtime_unavailable",
      error: "pool disposed",
      workerReusable: false,
    });
    createSpy.mockResolvedValueOnce(fakePool);
    const runner = await makeContainerRunner();

    const result = (
      await runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() })
    )._unsafeUnwrap();

    expect(result).toMatchObject({
      status: "error",
      errorKind: "runtime_unavailable",
      error: "pool disposed (no skill code ran)",
    });
    const run = await db.query.skillRuns.findFirst();
    expect(run).toMatchObject({ recoveryPoint: "finished", deadlineAt: null });
  });

  it("invoke after shutdown throws and never calls ContainerWorkerPool.create", async () => {
    const runner = await makeContainerRunner();
    // No pool was ever created. Shutdown still flips `#disposed` so a
    // post-shutdown container invoke can't lazy-spawn one.
    await runner.shutdown();

    await expect(
      runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }),
    ).rejects.toThrow(/pool requested after shutdown/);
    expect(createSpy).not.toHaveBeenCalled();
  });

  it("forwards depsCacheVolumeName to the warm pool", async () => {
    const fakePool = makeFakePool();
    createSpy.mockResolvedValue(fakePool);
    const runner = await SkillRunnerImpl.create({
      releaseVersion: "dev",
      store,
      runInTx: tx,
      drafts: deployDrafts(),
      secretsStore: makeMockSecrets(),
      mcpStore: mockMcpStore(),
      userTimezone: "UTC",
      defaultRunAs: DEFAULT_RUN_AS,
      ...offlineWasm(wasmRoot),
      sandbox: mock<SandboxClient>(),
      depsCacheVolumeName: "cogmo-skills-deps-cache",
    });
    await runner.__registerForTests({
      name: "container-test",
      manifestSource: CONTAINER_MANIFEST,
      body: CONTAINER_BODY,
    });

    (await runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }))._unsafeUnwrap();

    expect(createSpy).toHaveBeenCalledTimes(1);
    const poolArgs = createSpy.mock.calls[0]?.[0] as { depsCacheVolumeName?: string };
    expect(poolArgs.depsCacheVolumeName).toBe("cogmo-skills-deps-cache");
  });

  it("shutdown awaits in-flight pool init and disposes the late-arriving pool", async () => {
    const fakePool = makeFakePool();
    let resolveCreate: (p: ContainerWorkerPool) => void = () => {};
    createSpy.mockImplementation(
      () => new Promise<ContainerWorkerPool>((r) => (resolveCreate = r)),
    );
    const runner = await makeContainerRunner();

    // Kick off pool init via an invoke — it will hang on the
    // controlled create promise.
    const inflight = runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() });
    inflight.catch(() => undefined); // suppress unhandled-rejection — we await it explicitly below
    await new Promise<void>((r) => setImmediate(r));
    expect(createSpy).toHaveBeenCalledTimes(1);

    // Begin shutdown while pool init is still pending. Shutdown
    // awaits the in-flight promise rather than tearing down empty.
    let shutdownResolved = false;
    const shutdownPromise = runner.shutdown().then(() => {
      shutdownResolved = true;
    });
    await new Promise<void>((r) => setImmediate(r));
    // Shutdown is blocked on the pending create — proves the await.
    expect(shutdownResolved).toBe(false);

    // Resolve create; shutdown should now run pool.dispose.
    resolveCreate(fakePool);
    await shutdownPromise;
    await inflight;

    expect(shutdownResolved).toBe(true);
    expect(fakePool.dispose).toHaveBeenCalledTimes(1);
  });

  it("shutdown during a pool start that fails resolves, and no pool starts after it", async () => {
    const start = Promise.withResolvers<ContainerWorkerPool>();
    createSpy.mockImplementation(() => start.promise);
    const runner = await makeContainerRunner();

    const inflight = runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() });
    inflight.catch(() => undefined); // awaited below
    await new Promise<void>((r) => setImmediate(r));
    const shutdown = runner.shutdown();
    start.reject(new Error("sandbox unreachable"));

    await expect(shutdown).resolves.toBeUndefined();
    await expect(inflight).rejects.toThrow("sandbox unreachable");
    await expect(
      runner.invoke({ name: "container-test", inputs: {}, runAs: runAs() }),
    ).rejects.toThrow(/pool requested after shutdown/);
    expect(createSpy).toHaveBeenCalledTimes(1);
  });
});

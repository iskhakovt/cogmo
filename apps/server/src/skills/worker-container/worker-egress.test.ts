import { PassThrough } from "node:stream";
import { err, ok } from "neverthrow";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxClient, SandboxSession } from "../../sandbox/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeExecHandle } from "../../test/coding-fixtures.js";
import { sendingGate } from "../../test/factories.js";
import { captureLogLines } from "../../test/log-lines.js";
import { BRIDGE_LISTENS, fakeExec } from "../../test/session-harness.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import {
  egressMask,
  mintEgressCredential,
  proxyAuthorization,
  proxyUrl,
} from "../egress/credential.js";
import type { TaskResult } from "../protocol.js";
import { SUPERVISOR_PROTOCOL_VERSION, TaskInvokeSchema } from "../protocol.js";
import { asTaskUser } from "./task-isolation.js";
import { ContainerSkillWorker, type InvokeParams } from "./worker.js";

/** A worker behind the egress proxy (design/skills-egress.md → Egress proxy → One path). */

const RUN = "0190a5f0-0000-7000-8000-000000000001";
const DEPS = { lockfileHash: "ab".repeat(32), lockfileContents: "httpx==0.27.0\n" };
const VOLUME = "cogmo-skills-venvs";
const KEY = new Uint8Array(32).fill(1);
const EGRESS_SOCKET = {
  targetPath: "/egress/proxy.sock",
  caBundlePath: "/sockets/egress-ca/x.pem",
};
const CA_ENV = { SSL_CERT_FILE: "/run/cogmo/egress-ca.pem" };

const credentialOf = (subjectClass: "run" | "populate") =>
  mintEgressCredential(KEY, { class: subjectClass, runId: RUN });
const envOf = (subjectClass: "run" | "populate") => ({
  HTTPS_PROXY: proxyUrl(credentialOf(subjectClass), 3128),
});
/** Every way a process can write the credential down. */
const FORMS = [
  credentialOf("run"),
  new URL(proxyUrl(credentialOf("run"), 3128)).password,
  proxyAuthorization(credentialOf("run")).replace("Basic ", ""),
];

const INSTALL_PASSWORD = new URL(proxyUrl(credentialOf("populate"), 3128)).password;

let sandbox: ReturnType<typeof mock<SandboxClient>>;
let session: ReturnType<typeof mock<SandboxSession>>;
/** The populate session, which the sandbox creates where the venv is missing. */
let installSession: ReturnType<typeof mock<SandboxSession>>;
let egress: ReturnType<typeof mock<ContainerEgress>>;
let stderr: PassThrough;
/** What the supervisor answers a task with. */
let result: Pick<TaskResult, "ok"> & Record<string, unknown>;
/** The `task_invoke` frames sent. */
let sent: Array<ReturnType<typeof TaskInvokeSchema.parse>>;
let populate: { exitCode: number; stderr: string };

beforeEach(() => {
  result = { ok: true, output: null };
  sent = [];
  populate = { exitCode: 0, stderr: "" };
  stderr = new PassThrough();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.on("data", (chunk: Buffer) => {
    const task = TaskInvokeSchema.parse(JSON.parse(String(chunk)));
    sent.push(task);
    const frames = [
      { type: "task_result", id: task.id, ...result },
      { type: "task_exited", id: task.id },
    ];
    stdout.write(frames.map((frame) => `${JSON.stringify(frame)}\n`).join(""));
  });
  session = mock<SandboxSession>();
  session.execStreaming.mockImplementation(async (cmd) => {
    expect(cmd).not.toContain("populate");
    const ready = { type: "supervisor_ready", protocolVersion: SUPERVISOR_PROTOCOL_VERSION };
    stdout.write(`${JSON.stringify(ready)}\n`);
    return { ...fakeExecHandle({ stdin }), stdout, stderr };
  });
  venvReady(false);
  installSession = mock<SandboxSession>();
  installSession.execStreaming.mockImplementation(async (cmd, opts) =>
    cmd.includes("populate")
      ? fakeExec(populate, opts?.signal, () => {})
      : fakeExec(BRIDGE_LISTENS, opts?.signal, () => {}),
  );
  sandbox = mock<SandboxClient>();
  sandbox.create.mockImplementation(async (spec) =>
    spec.dependencyCache?.readOnly === false ? installSession : session,
  );
  sandbox.ensureImagePresent.mockResolvedValue();
  sandbox.delete.mockResolvedValue();
  egress = mock<ContainerEgress>();
  egress.session.mockResolvedValue(
    ok({ egressSocket: EGRESS_SOCKET, env: CA_ENV, caGeneration: 3 }),
  );
  egress.healthy.mockResolvedValue(true);
  egress.grant.mockImplementation((subject) => {
    if ("registerSessionId" in subject) throw new Error("a worker serves runs");
    return { proxyEnv: envOf(subject.class), mask: egressMask(credentialOf(subject.class)) };
  });
});

async function leased(
  way: { egress?: ContainerEgress } = { egress },
): Promise<ContainerSkillWorker> {
  const worker = await ContainerSkillWorker.create({
    workerId: "w-egress",
    sandbox,
    image: "cogmo-skills:test",
    expiresAt: new Date(Date.now() + 60_000),
    depsCacheVolumeName: VOLUME,
    ...way,
  });
  worker.tryAcquire()._unsafeUnwrap();
  return worker;
}

function params(overrides: Partial<InvokeParams> = {}): InvokeParams {
  return {
    taskId: RUN,
    run: { id: RUN, key: "key" },
    skillName: "test",
    body: "",
    inputs: {},
    networked: true,
    ctxHandler: { handle: async () => ok(null) },
    dispatch: sendingGate(),
    wallClockS: 60,
    ...overrides,
  };
}

const populates = () =>
  installSession.execStreaming.mock.calls.filter(([cmd]) => cmd.includes("populate"));

/** Whether the venv is there already, as the check inside the container says. */
function venvReady(ready: boolean): void {
  session.exec.mockResolvedValue({
    stdout: "",
    stderr: "",
    exitCode: ready ? 0 : 1,
    wallTimeSeconds: 0,
    truncated: false,
  });
}

describe("a worker's session", () => {
  it("has no network, the proxy's socket and the CA variables", async () => {
    const worker = await leased();

    expect(sandbox.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        network: "none",
        dockerSocket: false,
        egressSocket: EGRESS_SOCKET,
        env: CA_ENV,
      }),
    );
    expect(worker.caGeneration).toBe(3);
  });

  it("is not created when it cannot have a way out", async () => {
    egress.session.mockResolvedValue(err({ kind: "no_active_ca" }));

    await expect(leased()).rejects.toThrow("no way out: no_active_ca");
    expect(sandbox.create).not.toHaveBeenCalled();
  });

  it("is not retried on a network when the backend refuses it", async () => {
    sandbox.create.mockRejectedValue(new Error("egress socket could not be bound"));

    await expect(leased()).rejects.toThrow("could not be bound");
    expect(sandbox.create).toHaveBeenCalledTimes(1);
  });

  it("has the bridge network and nothing of the proxy's where it is off", async () => {
    const worker = await leased({});
    const [spec] = expectDefined(sandbox.create.mock.calls[0], "the create");
    const outcome = await worker.invoke(params({ deps: DEPS }));

    expect(spec.network).toBe("bridge");
    expect(spec).not.toHaveProperty("egressSocket");
    expect(spec).not.toHaveProperty("env");
    expect(worker.caGeneration).toBeNull();
    expect(outcome.ok).toBe(true);
    expect(sent[0]).not.toHaveProperty("env");
    expect(populates()[0]?.[1]?.env).toEqual({ UV_NO_CONFIG: "1" });
  });
});

describe("a task's credentials", () => {
  it("are its run's, in the task's own environment and the install's", async () => {
    const worker = await leased();
    const outcome = await worker.invoke(params({ deps: DEPS }));

    expect(outcome.ok).toBe(true);
    expect(sent[0]?.env).toEqual(envOf("run"));
    expect(populates()[0]?.[1]?.env).toEqual({
      UV_NO_CONFIG: "1",
      UV_CONCURRENT_DOWNLOADS: "8",
      ...envOf("populate"),
    });
    expect(egress.grant.mock.calls.map(([subject]) => subject)).toEqual([
      { class: "populate", runId: RUN },
      { class: "run", runId: RUN },
    ]);
  });

  it("reach the install in a session of its own, behind the proxy as the worker is", async () => {
    const worker = await leased();
    await worker.invoke(params({ deps: DEPS }));

    expect(sandbox.create.mock.calls.map(([spec]) => spec)).toEqual([
      expect.objectContaining({ dependencyCache: { volume: VOLUME, readOnly: true } }),
      expect.objectContaining({
        dependencyCache: { volume: VOLUME, readOnly: false },
        network: "none",
        dockerSocket: false,
        egressSocket: EGRESS_SOCKET,
        env: CA_ENV,
      }),
    ]);
  });

  it("are in no container environment and no command line", async () => {
    const worker = await leased();
    await worker.invoke(params({ deps: DEPS }));

    expect(populates()).toHaveLength(1);
    const seen = JSON.stringify([
      sandbox.create.mock.calls,
      session.execStreaming.mock.calls.map(([cmd]) => cmd),
      installSession.execStreaming.mock.calls.map(([cmd]) => cmd),
      session.exec.mock.calls,
    ]);
    for (const form of [...FORMS, INSTALL_PASSWORD]) expect(seen).not.toContain(form);
  });

  it.each(FORMS)("are masked in what the skill returned or raised (%#)", async (form) => {
    const worker = await leased();
    result = { ok: true, output: { env: [`a ${form} b`], [form]: 1 } };
    expect(await worker.invoke(params())).toMatchObject({
      output: { env: ["a [egress credential] b"], "[egress credential]": 1 },
    });

    result = { ok: false, errorKind: "skill_raised", error: `ProxyError: ${form}` };
    expect(await worker.invoke(params())).toMatchObject({
      error: "ProxyError: [egress credential]",
    });

    result = { ok: false, errorKind: "output_invalid", error: form, output: [form] };
    expect(await worker.invoke(params())).toMatchObject({
      error: "[egress credential]",
      output: ["[egress credential]"],
    });
  });

  it.each(FORMS)(
    "are masked in the log of its stderr, cut between two reads (%#)",
    async (form) => {
      const lines = captureLogLines("debug");
      const worker = await leased();
      await worker.invoke(params());

      stderr.write(`proxy is ${form.slice(0, 50)}`);
      stderr.write(`${form.slice(50)}, sorry\n`);
      await vi.waitFor(() => expect(JSON.stringify(lines())).toContain("sorry"));

      expect(lines().map(({ msg }) => msg)).toContain("proxy is [egress credential], sorry");
    },
  );

  it("are masked in the last lines of the task before", async () => {
    const lines = captureLogLines("debug");
    const late = "run.late";
    egress.grant.mockReturnValueOnce({ proxyEnv: {}, mask: egressMask(late) });
    const worker = await leased();
    await worker.invoke(params());
    await worker.invoke(params());

    stderr.write(`${late} then ${FORMS[0]}\n`);
    await vi.waitFor(() =>
      expect(lines().map(({ msg }) => msg)).toContain(
        "[egress credential] then [egress credential]",
      ),
    );
  });

  it.each([
    ["written before the next task was sent", 1],
    ["arriving after it was", 2],
  ])("are masked in a line no task ended, %s", async (_name, sentBefore) => {
    const lines = captureLogLines("debug");
    for (const credential of ["run.task-a", "run.task-b", "run.task-c"]) {
      egress.grant.mockReturnValueOnce({ proxyEnv: {}, mask: egressMask(credential) });
    }
    const worker = await leased();
    for (let task = 1; task <= 3; task += 1) {
      await worker.invoke(params());
      if (task === sentBefore) {
        stderr.write("proxy is run.task-a");
        await new Promise((read) => setImmediate(read));
      }
    }

    stderr.write("\nnext\n");
    await vi.waitFor(() => expect(lines().map(({ msg }) => msg)).toContain("next"));

    const logged = lines().map(({ msg }) => msg);
    expect(logged).toContain("proxy is [egress credential]");
    expect(JSON.stringify(logged)).not.toContain("run.task-a");
    expect(logged).not.toContain("");
  });

  it.each(FORMS)("are masked in a line the next task's start cuts in two (%#)", async (form) => {
    const lines = captureLogLines("debug");
    const worker = await leased();
    await worker.invoke(params());
    // Far enough from its end that each part holds enough of the MAC to be masked.
    const cut = form.length - 20;
    stderr.write(`proxy is ${form.slice(0, cut)}`);
    await new Promise((read) => setImmediate(read));
    await worker.invoke(params());

    stderr.write(`${form.slice(cut)}, sorry\n`);
    await vi.waitFor(() => expect(JSON.stringify(lines())).toContain("sorry"));

    const logged = lines().map(({ msg }) => msg);
    expect(logged).toContain("proxy is [egress credential]");
    expect(logged).toContain("[egress credential], sorry");
  });

  it("are masked in a failed install's message", async () => {
    populate = { exitCode: 1, stderr: `error: proxy ${INSTALL_PASSWORD} refused` };
    const worker = await leased();

    expect(await worker.invoke(params({ deps: DEPS }))).toMatchObject({
      errorKind: "dependency_unavailable",
      error: "skill_venv_populate_failed: error: proxy [egress credential] refused",
    });
  });
});

describe("with the proxy off", () => {
  const [form = ""] = FORMS;

  it("nothing a task reports or an install prints is masked", async () => {
    const worker = await leased({});
    result = { ok: true, output: { [form]: form } };
    expect(await worker.invoke(params())).toMatchObject({ output: { [form]: form } });
    result = { ok: false, errorKind: "skill_raised", error: form };
    expect(await worker.invoke(params())).toMatchObject({ error: form });

    populate = { exitCode: 1, stderr: form };
    expect(await worker.invoke(params({ deps: DEPS }))).toMatchObject({
      errorKind: "dependency_unavailable",
      error: `skill_venv_populate_failed: ${form}`,
    });
  });

  it("its stderr is logged as it is read, whatever its length", async () => {
    const lines = captureLogLines("debug");
    await leased({});
    const text = `${form}\n${"x".repeat(70_000)}`;

    stderr.write(`${text}\n`);

    await vi.waitFor(() => expect(lines().map(({ msg }) => msg)).toContain(text));
  });
});

describe("the worker's stderr behind the proxy", () => {
  it("keeps a line of 64 Ki characters whose CRLF is cut between two reads", async () => {
    const lines = captureLogLines("debug");
    await leased();
    const longest = "y".repeat(64 * 1024);

    stderr.write(`${longest}\r`);
    stderr.write("\nnext\n");

    await vi.waitFor(() => expect(lines().map(({ msg }) => msg)).toContain("next"));
    expect(lines().map(({ msg }) => msg)).toContain(longest);
  });

  it.each([
    ["with its end in one read", (line: string) => [`${line}\n`]],
    ["over several reads", (line: string) => [line.slice(0, 60_000), line.slice(60_000), "\n"]],
  ])("drops a line over 64 Ki characters %s, and logs the next", async (_name, reads) => {
    const lines = captureLogLines("debug");
    await leased();
    const longest = "y".repeat(64 * 1024);

    // One the splitter passes on, and one it stops buffering.
    for (const over of [1, 2]) {
      for (const read of reads("x".repeat(64 * 1024 + over))) stderr.write(read);
    }
    stderr.write(`${longest}\nnext\n`);

    await vi.waitFor(() => expect(lines().map(({ msg }) => msg)).toContain("next"));
    const logged = lines().map(({ msg }) => String(msg));
    expect(logged.filter((msg) => msg.includes("x".repeat(100)))).toEqual([]);
    expect(logged).toContain(longest);
  });
});

describe("an install the proxy dies under", () => {
  it("ends as egress_unavailable, with what the install said", async () => {
    egress.healthy.mockResolvedValueOnce(true).mockResolvedValue(false);
    populate = { exitCode: 1, stderr: `connection refused by ${INSTALL_PASSWORD}` };
    const worker = await leased();
    const dispatch = sendingGate();

    expect(await worker.invoke(params({ networked: false, deps: DEPS, dispatch }))).toEqual({
      ok: false,
      errorKind: "egress_unavailable",
      error:
        "the egress proxy is not answering; the install ended with: " +
        "skill_venv_populate_failed: connection refused by [egress credential]",
      workerReusable: true,
    });
    expect(dispatch).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
});

describe("a task while the proxy is not answering", () => {
  beforeEach(() => {
    egress.healthy.mockResolvedValue(false);
  });

  it.each([
    ["a network: block", { networked: true }, true],
    ["a network: block and dependencies already installed", { networked: true, deps: DEPS }, true],
    ["dependencies to install", { networked: false, deps: DEPS }, false],
  ])("is not dispatched with %s", async (_name, needs, ready) => {
    venvReady(ready);
    const worker = await leased();
    const dispatch = sendingGate();

    const outcome = await worker.invoke(params({ ...needs, dispatch }));

    assert(!outcome.ok);
    expect(outcome.errorKind).toBe("egress_unavailable");
    expect(outcome.workerReusable).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
    expect(populates()).toEqual([]);
    // The worker's own create: no populate session was started.
    expect(sandbox.create).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([]);
    expect(worker.release().isOk()).toBe(true);
    expect(worker.state).toBe("idle");
  });

  it.each([
    ["needs neither", { networked: false }],
    ["has its dependencies installed", { networked: false, deps: DEPS }],
  ])("runs when it %s", async (_name, needs) => {
    venvReady(true);
    const worker = await leased();

    expect((await worker.invoke(params(needs))).ok).toBe(true);
  });

  it("looks for its dependencies as the task uid, which can read them", async () => {
    venvReady(true);
    const worker = await leased();
    await worker.invoke(params({ networked: false, deps: DEPS }));

    const [cmd] = expectDefined(session.exec.mock.calls[0], "the check");
    expect(cmd).toEqual(asTaskUser(cmd.slice(cmd.indexOf("sh"))));
  });

  it("is not dispatched when the installed dependencies cannot be checked", async () => {
    session.exec.mockRejectedValue(new Error("exec failed"));
    const worker = await leased();

    expect(await worker.invoke(params({ networked: false, deps: DEPS }))).toMatchObject({
      errorKind: "egress_unavailable",
    });
  });
});

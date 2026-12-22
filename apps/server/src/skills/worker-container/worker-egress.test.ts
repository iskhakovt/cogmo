import { PassThrough } from "node:stream";
import { ok } from "neverthrow";
import { assert, beforeEach, describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SandboxClient, SandboxSession } from "../../sandbox/index.js";
import { expectDefined } from "../../test/assertions.js";
import { fakeExecHandle } from "../../test/coding-fixtures.js";
import { sendingGate } from "../../test/factories.js";
import { captureLogLines } from "../../test/log-lines.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import { mintEgressCredential, proxyAuthorization, proxyUrl } from "../egress/credential.js";
import type { TaskResult } from "../protocol.js";
import { SUPERVISOR_PROTOCOL_VERSION, TaskInvokeSchema } from "../protocol.js";
import { ContainerSkillWorker, type InvokeParams } from "./worker.js";

/** A worker behind the egress proxy (design/skills.md → Egress proxy → One path). */

const RUN = "0190a5f0-0000-7000-8000-000000000001";
const DEPS = { lockfileHash: "ab".repeat(32), lockfileContents: "httpx==0.27.0\n" };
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
const FORMS = (["run", "populate"] as const).flatMap((subjectClass) => {
  const url = new URL(proxyUrl(credentialOf(subjectClass), 3128));
  const basic = proxyAuthorization(credentialOf(subjectClass)).replace("Basic ", "");
  return [credentialOf(subjectClass), url.password, basic];
});

let sandbox: ReturnType<typeof mock<SandboxClient>>;
let session: ReturnType<typeof mock<SandboxSession>>;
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
    if (cmd[3] === "populate") {
      return fakeExecHandle({
        stdin: new PassThrough(),
        stderr: populate.stderr,
        exited: new Promise((resolve) =>
          setImmediate(() => resolve(ok({ exitCode: populate.exitCode }))),
        ),
      });
    }
    const ready = { type: "supervisor_ready", protocolVersion: SUPERVISOR_PROTOCOL_VERSION };
    stdout.write(`${JSON.stringify(ready)}\n`);
    return { ...fakeExecHandle({ stdin }), stdout, stderr };
  });
  sandbox = mock<SandboxClient>();
  sandbox.create.mockResolvedValue(session);
  egress = mock<ContainerEgress>();
  egress.session.mockResolvedValue({ egressSocket: EGRESS_SOCKET, env: CA_ENV, caGeneration: 3 });
  egress.healthy.mockResolvedValue(true);
  egress.proxyEnv.mockImplementation((subject) => {
    if ("registerSessionId" in subject) throw new Error("a worker serves runs");
    return envOf(subject.class);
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

const populates = () => session.execStreaming.mock.calls.filter(([cmd]) => cmd[3] === "populate");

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
    egress.session.mockRejectedValue(new Error("no CA yet"));

    await expect(leased()).rejects.toThrow("no CA yet");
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
    expect(egress.proxyEnv.mock.calls.map(([subject]) => subject)).toEqual([
      { class: "populate", runId: RUN },
      { class: "run", runId: RUN },
    ]);
  });

  it("are in no container environment and no command line", async () => {
    const worker = await leased();
    await worker.invoke(params({ deps: DEPS }));

    const seen = JSON.stringify([
      sandbox.create.mock.calls,
      session.execStreaming.mock.calls.map(([cmd]) => cmd),
      session.exec.mock.calls,
    ]);
    for (const form of FORMS) expect(seen).not.toContain(form);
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
      await leased();

      stderr.write(`proxy is ${form.slice(0, 50)}`);
      stderr.write(`${form.slice(50)}, sorry\n`);
      await vi.waitFor(() => expect(JSON.stringify(lines())).toContain("sorry"));

      expect(lines().map(({ msg }) => msg)).toContain("proxy is [egress credential], sorry");
    },
  );

  it("are masked in a failed install's message", async () => {
    populate = { exitCode: 1, stderr: `error: proxy ${FORMS[4]} refused` };
    const worker = await leased();

    expect(await worker.invoke(params({ deps: DEPS }))).toMatchObject({
      errorKind: "dependency_unavailable",
      error: "skill_venv_populate_failed: error: proxy [egress credential] refused",
    });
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

  it("is not dispatched when the installed dependencies cannot be checked", async () => {
    session.exec.mockRejectedValue(new Error("exec failed"));
    const worker = await leased();

    expect(await worker.invoke(params({ networked: false, deps: DEPS }))).toMatchObject({
      errorKind: "egress_unavailable",
    });
  });
});

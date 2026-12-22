import { describe, expect, it, vi } from "vitest";
import { expectDefined } from "../../test/assertions.js";
import { EGRESS_SESSION, grantOf, stubContainerEgress } from "../../test/container-egress.js";
import {
  BRIDGE_LISTENS,
  type ExecScript,
  type SessionHarness,
  sessionHarness,
} from "../../test/session-harness.js";
import { isUuid } from "../../util/uuid.js";
import { DEFAULT_DEPENDENCY_SESSION_LIMITS } from "../deps.js";
import { RUNTIME_PYTHON } from "../protocol.js";
import { makeSandboxCpythonChecks } from "./check-session.js";

const VOLUME = "cogmo-skills-venvs";
const LOCKFILE = { hash: "c".repeat(64), contents: "idna==3.10 --hash=sha256:00\n" };
const BODY = "import idna\n\n\nasync def run(inputs, ctx):\n    return idna.__name__\n";
const FINDING = { id: "ruff", line: 1, column: 8, message: "F401 `os` imported but unused" };
const SUPPRESSION = { tool: "pyrefly", code: "bad-return", line: 5 };
const FINDINGS_REPLY = `${JSON.stringify({
  type: "check_findings",
  findings: [FINDING],
  suppressions: [SUPPRESSION],
  toolchainVersion: "2.17.0",
  testRunner: true,
})}\n`;
/** The runtime interpreter, which `deps.test.ts` pins against the skills image. */
const CHECK_RUNNER = [RUNTIME_PYTHON, "-I", "-m", "cogmo_skills_runtime.check"];
/** The populate script's command: `sh -c <script> populate <hash> <worker id>`. */
const POPULATE = ["sh", "-c"];

function checks(h: SessionHarness, depsCacheVolumeName: string | undefined) {
  return makeSandboxCpythonChecks({
    sandbox: h.sandbox,
    image: "cogmo-skills:test",
    depsCacheVolumeName,
  });
}

const INSTALL_GRANT = grantOf({
  class: "verify_install",
  registerSessionId: "0190a5f0-0000-7000-8000-000000000001",
});
/** An exec's, that runs uv through the proxy. */
const PROXIED_UV = { UV_NO_CONFIG: "1", UV_CONCURRENT_DOWNLOADS: "8", ...INSTALL_GRANT.proxyEnv };
const BRIDGE = [RUNTIME_PYTHON, "-I", "-m", "cogmo_skills_runtime.bridge"];

/** How long past its creation each recorded session expires. */
function expiries(h: SessionHarness, createdBy: number): number[] {
  return h.specs.map((spec) => spec.expiresAt.getTime() - createdBy);
}

describe("makeSandboxCpythonChecks", () => {
  it("checks a skill with no dependencies in one session with no network, under Cogmo's limits", async () => {
    const h = sessionHarness({ stdout: FINDINGS_REPLY, exitCode: 0 });
    const before = Date.now();

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: [],
      lockfile: null,
      signal: undefined,
    });

    expect(checked._unsafeUnwrap()).toEqual({
      findings: [FINDING],
      suppressions: [SUPPRESSION],
      toolchainVersion: "2.17.0",
      testRunner: true,
    });
    expect(h.specs).toHaveLength(1);
    const [spec] = h.specs;
    expect(spec).toMatchObject({
      network: "none",
      image: "cogmo-skills:test",
      resourceLimits: DEFAULT_DEPENDENCY_SESSION_LIMITS,
    });
    expect(spec).not.toHaveProperty("depsCacheVolume");
    expect(isUuid(expectDefined(spec, "spec").taskId)).toBe(true);
    // The tools' 120 s, and the 60 s margin before the reaper may take it.
    const [expiry] = expiries(h, before);
    expect(expiry).toBeGreaterThanOrEqual(180_000);
    expect(expiry).toBeLessThan(181_000);
    expect(h.execs).toEqual([
      {
        cmd: CHECK_RUNNER,
        stdin: JSON.stringify({ body: BODY, testBody: null, dependencies: [], lockfileHash: null }),
      },
    ]);
    expect(h.deleted).toBe(1);
  });

  it("hands the runner test_skill.py, and keeps the file each finding names", async () => {
    const tests = "from skill import run\n\n\ndef test_run():\n    assert run\n";
    const inTests = { ...FINDING, file: "test_skill.py" };
    const inBody = { ...FINDING, file: "skill.py" };
    const reply = { type: "check_findings", findings: [inTests, inBody], suppressions: [] };
    const h = sessionHarness({
      stdout: `${JSON.stringify({ ...reply, toolchainVersion: "2.18.0" })}\n`,
      exitCode: 0,
    });

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: tests,
      dependencies: [],
      lockfile: null,
      signal: undefined,
    });

    expect(checked._unsafeUnwrap().findings).toEqual([inTests, inBody]);
    expect(h.execs[0]?.stdin).toBe(
      JSON.stringify({ body: BODY, testBody: tests, dependencies: [], lockfileHash: null }),
    );
  });

  it("reads a finding without a file, from an image older than the test file's checks, as naming none", async () => {
    // FINDINGS_REPLY's finding names no file, as such an image writes it.
    const h = sessionHarness({ stdout: FINDINGS_REPLY, exitCode: 0 });

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: "def test_run():\n    pass\n",
      dependencies: [],
      lockfile: null,
      signal: undefined,
    });

    expect(checked._unsafeUnwrap().findings).toEqual([FINDING]);
  });

  it("reads a reply without testRunner, an image older than the test runner, as running no tests", async () => {
    const reply = {
      type: "check_findings",
      findings: [],
      suppressions: [],
      toolchainVersion: "2.16.0",
    };
    const h = sessionHarness({ stdout: `${JSON.stringify(reply)}\n`, exitCode: 0 });

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: [],
      lockfile: null,
      signal: undefined,
    });

    expect(checked._unsafeUnwrap()).toEqual({
      findings: [],
      suppressions: [],
      toolchainVersion: "2.16.0",
      testRunner: false,
    });
  });

  it("checks a skill with no dependencies with no network where no volume is shared", async () => {
    const h = sessionHarness({ stdout: FINDINGS_REPLY, exitCode: 0 });

    const checked = await checks(h, undefined).check({
      body: BODY,
      testBody: null,
      dependencies: [],
      lockfile: null,
      signal: undefined,
    });

    expect(checked.isOk()).toBe(true);
    expect(h.specs.map((s) => s.network)).toEqual(["none"]);
  });

  it("installs the dependencies on the shared volume with network, then checks with that volume and none", async () => {
    const h = sessionHarness({ exitCode: 0 }, { stdout: FINDINGS_REPLY, exitCode: 0 });
    const before = Date.now();

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: ["idna==3.10"],
      lockfile: LOCKFILE,
      signal: undefined,
    });

    expect(checked.isOk()).toBe(true);
    const volume = { volumeName: VOLUME };
    expect(h.specs.map((s) => [s.network, s.depsCacheVolume, s.resourceLimits])).toEqual([
      ["bridge", volume, DEFAULT_DEPENDENCY_SESSION_LIMITS],
      ["none", volume, DEFAULT_DEPENDENCY_SESSION_LIMITS],
    ]);
    // The install's 180 s, then the tools' 120 s, each with the margin.
    const [install, check] = expiries(h, before);
    expect(install).toBeGreaterThanOrEqual(240_000);
    expect(check).toBeGreaterThanOrEqual(180_000);
    expect(check).toBeLessThan(181_000);
    expect(h.execs.map((e) => e.cmd.slice(0, 2))).toEqual([POPULATE, CHECK_RUNNER.slice(0, 2)]);
    expect(h.execs[0]?.stdin).toBe(LOCKFILE.contents);
    expect(h.execs[1]?.stdin).toBe(
      JSON.stringify({
        body: BODY,
        testBody: null,
        dependencies: ["idna==3.10"],
        lockfileHash: LOCKFILE.hash,
      }),
    );
    expect(h.deleted).toBe(2);
  });

  it("populates the venv in the check session itself, with network, where no volume is shared", async () => {
    const h = sessionHarness({ exitCode: 0 }, { stdout: FINDINGS_REPLY, exitCode: 0 });
    const before = Date.now();

    const checked = await checks(h, undefined).check({
      body: BODY,
      testBody: null,
      dependencies: ["idna==3.10"],
      lockfile: LOCKFILE,
      signal: undefined,
    });

    expect(checked.isOk()).toBe(true);
    expect(h.specs).toHaveLength(1);
    expect(h.specs[0]).toMatchObject({ network: "bridge" });
    expect(h.specs[0]).not.toHaveProperty("depsCacheVolume");
    // The tools' 120 s plus the install's 180 s, and the margin.
    const [expiry] = expiries(h, before);
    expect(expiry).toBeGreaterThanOrEqual(360_000);
    expect(expiry).toBeLessThan(361_000);
    expect(h.execs.map((e) => e.cmd.slice(0, 2))).toEqual([POPULATE, CHECK_RUNNER.slice(0, 2)]);
    expect(h.deleted).toBe(1);
  });

  it.each([
    {
      name: "no wheel under --only-binary",
      stderr:
        "error: No solution found when resolving dependencies\n  cause: Because sdistonly==1.0 has no usable wheels and you require sdistonly==1.0, we can conclude that your requirements are unsatisfiable.",
    },
    {
      name: "no wheel for the interpreter",
      stderr:
        "error: No solution found when resolving dependencies\n  cause: Because cponly==1.0 has no wheels with a matching Python ABI tag (e.g., `cp314`) and you require cponly==1.0, we can conclude that your requirements are unsatisfiable.",
    },
    {
      name: "a hash mismatch",
      stderr: "error: Failed to download `okpkg==1.0`\n  cause: Hash mismatch for `okpkg==1.0`",
    },
  ])("reads an install uv refuses for $name as a verdict on the lockfile", async ({ stderr }) => {
    const h = sessionHarness({ stderr, exitCode: 1 });

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: ["idna==3.10"],
      lockfile: LOCKFILE,
      signal: undefined,
    });

    expect(checked._unsafeUnwrapErr()).toEqual({ kind: "lockfile_invalid", detail: stderr });
    // No check session runs on a lockfile that does not install.
    expect(h.specs).toHaveLength(1);
    expect(h.deleted).toBe(1);
  });

  it("reads any other install failure as a check that could not run", async () => {
    const stderr =
      "error: Failed to fetch: https://pypi.org/simple/idna/\n  cause: error sending request for url";
    const h = sessionHarness({ stderr, exitCode: 2 });

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: ["idna==3.10"],
      lockfile: LOCKFILE,
      signal: undefined,
    });

    expect(checked._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      detail: `the skill's dependencies did not install: ${stderr}`,
    });
    expect(h.specs).toHaveLength(1);
  });

  it("splits a check session's own populate the same way, running no tool after it", async () => {
    const stderr =
      "error: Failed to download `idna==3.10`\n  cause: Hash mismatch for `idna==3.10`";
    const h = sessionHarness({ stderr, exitCode: 1 });

    const checked = await checks(h, undefined).check({
      body: BODY,
      testBody: null,
      dependencies: ["idna==3.10"],
      lockfile: LOCKFILE,
      signal: undefined,
    });

    expect(checked._unsafeUnwrapErr()).toEqual({ kind: "lockfile_invalid", detail: stderr });
    expect(h.execs).toHaveLength(1);
    expect(h.deleted).toBe(1);
  });

  it("reads an install whose exec fails in transport as a check that could not run", async () => {
    const h = sessionHarness({
      failure: { kind: "transport_failed", error: new Error("socket closed") },
    });

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: ["idna==3.10"],
      lockfile: LOCKFILE,
      signal: undefined,
    });

    expect(checked._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      detail: expect.stringMatching(/^the install did not finish: /),
    });
  });

  it.each([
    {
      name: "a fatal reply",
      script: {
        stdout: `${JSON.stringify({ type: "fatal", error: "ruff exited 2: config unreadable" })}\n`,
        exitCode: 0,
      },
      detail: "the checks could not run: ruff exited 2: config unreadable",
    },
    {
      name: "an exit with no reply",
      script: { stderr: "Killed\n", exitCode: 137 },
      detail: "the check runner exited 137 with no reply: Killed",
    },
    {
      name: "a reply past its cap",
      script: { stdout: "x".repeat(1024 * 1024 + 1), exitCode: 0 },
      detail: "the check runner wrote more than 1048576 bytes to stdout",
    },
  ] satisfies { name: string; script: ExecScript; detail: string }[])(
    "reads $name as a check that could not run",
    async ({ script, detail }) => {
      const h = sessionHarness(script);

      const checked = await checks(h, VOLUME).check({
        body: BODY,
        testBody: null,
        dependencies: [],
        lockfile: null,
        signal: undefined,
      });

      expect(checked._unsafeUnwrapErr()).toEqual({ kind: "unavailable", detail });
      expect(h.deleted).toBe(1);
    },
  );

  it("reads a session that does not start as a check that could not run", async () => {
    const h = sessionHarness();
    vi.mocked(h.sandbox.create).mockRejectedValueOnce(new Error("daemon unreachable"));

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: [],
      lockfile: null,
      signal: undefined,
    });

    expect(checked._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      detail: "check session did not start: daemon unreachable",
    });
    expect(h.deleted).toBe(0);
  });

  it("stops the checks the register's signal aborts, and deletes the session", async () => {
    const h = sessionHarness({ hang: true });
    const controller = new AbortController();

    const pending = checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: [],
      lockfile: null,
      signal: controller.signal,
    });
    await vi.waitFor(() => expect(h.execs).toHaveLength(1));
    controller.abort(new Error("register deadline"));
    const checked = await pending;

    expect(checked._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      detail: "the check runner was stopped",
    });
    expect(h.deleted).toBe(1);
  });

  it("starts no session once the register's signal has aborted", async () => {
    const h = sessionHarness();

    const checked = await checks(h, VOLUME).check({
      body: BODY,
      testBody: null,
      dependencies: ["idna==3.10"],
      lockfile: LOCKFILE,
      signal: AbortSignal.abort(new Error("register deadline")),
    });

    expect(checked._unsafeUnwrapErr()).toEqual({
      kind: "unavailable",
      detail: "install session did not start: register deadline",
    });
    expect(h.specs).toEqual([]);
  });

  describe("behind the egress proxy", () => {
    const proxied = (h: SessionHarness, depsCacheVolumeName: string | undefined) =>
      makeSandboxCpythonChecks({
        sandbox: h.sandbox,
        image: "cogmo-skills:test",
        depsCacheVolumeName,
        egress: stubContainerEgress(),
      }).check({
        body: BODY,
        testBody: null,
        dependencies: ["idna==3.10"],
        lockfile: LOCKFILE,
        grant: INSTALL_GRANT,
        signal: undefined,
      });

    it("gives no session a network, and the install alone the credential", async () => {
      const h = sessionHarness(BRIDGE_LISTENS, { exitCode: 0 }, BRIDGE_LISTENS, {
        stdout: FINDINGS_REPLY,
        exitCode: 0,
      });

      expect((await proxied(h, VOLUME)).isOk()).toBe(true);
      expect(h.specs).toEqual([
        expect.objectContaining(EGRESS_SESSION),
        expect.objectContaining(EGRESS_SESSION),
      ]);
      expect(h.execs.map((e) => e.cmd.slice(0, 4))).toEqual([
        BRIDGE,
        expect.arrayContaining(POPULATE),
        BRIDGE,
        CHECK_RUNNER,
      ]);
      expect(h.envs).toEqual([undefined, PROXIED_UV, undefined, undefined]);
    });

    it("gives the tools of a session that installs too no credential", async () => {
      const h = sessionHarness(
        BRIDGE_LISTENS,
        { exitCode: 0 },
        { stdout: FINDINGS_REPLY, exitCode: 0 },
      );

      expect((await proxied(h, undefined)).isOk()).toBe(true);
      expect(h.specs).toEqual([expect.objectContaining(EGRESS_SESSION)]);
      expect(h.envs).toEqual([undefined, PROXIED_UV, undefined]);
    });

    it("masks the credential in what a failed install wrote", async () => {
      const h = sessionHarness(BRIDGE_LISTENS, {
        stderr: `error: proxy ${INSTALL_GRANT.proxyEnv.HTTPS_PROXY} refused`,
        exitCode: 2,
      });

      expect((await proxied(h, VOLUME))._unsafeUnwrapErr()).toEqual({
        kind: "unavailable",
        detail: expect.stringContaining("http://metadata:[egress credential]@127.0.0.1:3128"),
      });
    });

    it("runs nothing in a session whose bridge does not listen", async () => {
      const h = sessionHarness({ bridge: { says: "", dies: Promise.resolve() } });

      expect((await proxied(h, VOLUME))._unsafeUnwrapErr()).toEqual({
        kind: "unavailable",
        detail: expect.stringContaining("install session failed: the session's egress bridge"),
      });
      expect(h.execs).toHaveLength(1);
      expect(h.deleted).toBe(1);
    });
  });
});

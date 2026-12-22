import { err, ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import type { SkillRunAs, SkillRunServices } from "../skills/run-as.js";
import type { SkillRunner } from "../skills/runner.js";
import { captureIo, mockFilesService } from "../test/factories.js";
import { type CliIo, runCli } from "./run.js";
import { type EgressCheckCliDeps, type SkillsCliDeps, skillsCli } from "./skills.js";

function makeRunner(overrides: Partial<SkillRunner> = {}): SkillRunner {
  return mock<SkillRunner>({ listAll: vi.fn().mockResolvedValue([]), ...overrides });
}

/** The install owner with the default profile, as `main.ts` resolves them. */
const OWNER_RUN_AS: SkillRunAs = {
  userId: "019d0000-0000-7000-8000-0000000000a1",
  profileId: "019d0000-0000-7000-8000-0000000000b1",
  service: { memory: mock<SkillRunServices["memory"]>(), files: mockFilesService() },
};

function depsFor(runner: SkillRunner) {
  return {
    runner,
    ownerRunAs: vi.fn().mockResolvedValue(OWNER_RUN_AS),
    rotateEgressCa: vi.fn<SkillsCliDeps["rotateEgressCa"]>(),
    close: vi.fn<SkillsCliDeps["close"]>().mockResolvedValue(),
  };
}

/** For the commands that must not load `egress-check`'s dependencies. */
async function noEgressCheck(): Promise<EgressCheckCliDeps> {
  throw new Error("egress-check's dependencies loaded");
}

function run(argv: readonly string[], deps: SkillsCliDeps, io: CliIo): Promise<number> {
  return runCli(
    skillsCli(io, async () => deps, noEgressCheck),
    argv,
    io,
  );
}

describe("skillsCli", () => {
  it("prints help when no command given", async () => {
    const { io, out } = captureIo();
    const code = await run([], depsFor(makeRunner()), io);
    expect(code).toBe(0);
    expect(out.join("\n")).toMatch(/skills <subcommand>/);
  });

  it.each([["--help"], ["-h"], ["run", "--help"]])(
    "answers %j with help on stdout, exit 0, and no dependencies loaded",
    async (...argv) => {
      const { io, out, err } = captureIo();
      const loadDeps = vi.fn(async () => depsFor(makeRunner()));
      const code = await runCli(skillsCli(io, loadDeps, noEgressCheck), argv, io);
      expect(code).toBe(0);
      expect(out.join("\n")).toMatch(/skills/);
      expect(err).toEqual([]);
      expect(loadDeps).not.toHaveBeenCalled();
    },
  );

  it("prints (no skills) when list is empty", async () => {
    const { io, out } = captureIo();
    const code = await run(["list"], depsFor(makeRunner()), io);
    expect(code).toBe(0);
    expect(out).toEqual(["(no skills)"]);
  });

  it("prints a tab-separated row per skill, disabled ones and pending deploys included", async () => {
    const { io, out } = captureIo();
    const pendingId = "01960000-0000-7000-8000-000000000001";
    const runner = makeRunner({
      listAll: vi.fn().mockResolvedValue([
        {
          name: "echo",
          tier: "wasm",
          riskTier: "notify",
          disabled: false,
          gitSha: "abc12345",
          pendingDeploy: null,
        },
        {
          name: "mailer",
          tier: "wasm",
          riskTier: "approve",
          disabled: true,
          gitSha: "def67890",
          pendingDeploy: { id: pendingId, gitSha: "def67890" },
        },
      ]),
    });
    const code = await run(["list"], depsFor(runner), io);
    expect(code).toBe(0);
    expect(out).toEqual([
      "name\ttier\trisk\tdisabled\tgit_sha\tpending_deploy\tpending_git_sha",
      "echo\twasm\tnotify\tno\tabc12345\t-\t-",
      `mailer\twasm\tapprove\tyes\tdef67890\t${pendingId}\tdef67890`,
    ]);
  });

  it("rejects `run` without a name", async () => {
    const { io, err } = captureIo();
    const code = await run(["run"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/No value provided for name/);
  });

  it("rejects `run` with a name but no inputs", async () => {
    const { io, err } = captureIo();
    const code = await run(["run", "echo"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/No value provided for jsonInputs/);
  });

  it("rejects `run` with non-JSON inputs before loading dependencies", async () => {
    const { io, err } = captureIo();
    const loadDeps = vi.fn(async () => depsFor(makeRunner()));
    const code = await runCli(
      skillsCli(io, loadDeps, noEgressCheck),
      ["run", "echo", "{not json"],
      io,
    );
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/invalid JSON inputs/);
    expect(loadDeps).not.toHaveBeenCalled();
  });

  it("invokes the runner and prints success result with exit 0", async () => {
    const { io, out } = captureIo();
    const runner = makeRunner({
      invoke: vi.fn().mockResolvedValue(
        ok({
          runId: "run-1",
          status: "success",
          output: { echo: 2 },
        }),
      ),
    });
    const code = await run(["run", "echo", `{"x":1}`], depsFor(runner), io);
    expect(code).toBe(0);
    expect(runner.invoke).toHaveBeenCalledWith({
      name: "echo",
      inputs: { x: 1 },
      trigger: "manual",
      runAs: OWNER_RUN_AS,
    });
    const printed = out.join("\n");
    expect(printed).toContain('"status": "success"');
    expect(printed).toContain('"echo": 2');
  });

  it("resolves the owner's identity only for `run`", async () => {
    const deps = depsFor(makeRunner());
    await run(["list"], deps, captureIo().io);
    expect(deps.ownerRunAs).not.toHaveBeenCalled();
  });

  it("returns exit 1 when the run errors", async () => {
    const { io } = captureIo();
    const runner = makeRunner({
      invoke: vi.fn().mockResolvedValue(
        ok({
          runId: "run-2",
          status: "error",
          errorKind: "skill_raised",
          error: "boom",
        }),
      ),
    });
    const code = await run(["run", "echo", "{}"], depsFor(runner), io);
    expect(code).toBe(1);
  });

  it("returns exit 2 on unknown command", async () => {
    const { io, err } = captureIo();
    const code = await run(["nonsense"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/Not a valid subcommand name/);
  });

  it("returns exit 2 on an unknown flag", async () => {
    const { io, err } = captureIo();
    const code = await run(["list", "--verbose"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/--verbose\n\s+\^ Unknown arguments/);
  });

  it("accepts a JSON array as inputs (validation deferred to runner)", async () => {
    const { io } = captureIo();
    const runner = makeRunner({
      invoke: vi.fn().mockResolvedValue(ok({ runId: "r", status: "success", output: null })),
    });
    const code = await run(["run", "echo", "[1,2,3]"], depsFor(runner), io);
    expect(code).toBe(0);
    expect(runner.invoke).toHaveBeenCalledWith({
      name: "echo",
      inputs: [1, 2, 3],
      trigger: "manual",
      runAs: OWNER_RUN_AS,
    });
  });

  it("exits 1 naming a rejection on stderr", async () => {
    const { io, err: stderr } = captureIo();
    const runner = makeRunner({
      invoke: vi.fn().mockResolvedValue(err({ kind: "not_found", name: "echo" })),
    });
    const code = await run(["run", "echo", "{}"], depsFor(runner), io);
    expect(code).toBe(1);
    expect(stderr.join("\n")).toMatch(/invoke failed: skill not found: echo/);
  });

  it("exits 1 naming the packages a wasm skill could not get", async () => {
    const { io, err: stderr } = captureIo();
    const runner = makeRunner({
      invoke: vi.fn().mockResolvedValue(
        err({
          kind: "wasm_packages_unavailable",
          name: "echo",
          error: { kind: "network_failed", spec: "idna==3.10", message: "offline" },
        }),
      ),
    });
    const code = await run(["run", "echo", "{}"], depsFor(runner), io);
    expect(code).toBe(1);
    expect(stderr.join("\n")).toMatch(
      "invoke failed: skill 'echo' cannot run: its wasm packages are unavailable (network_failed: idna==3.10: offline)",
    );
  });

  it("catches a runner.invoke exception and exits 1 with stderr", async () => {
    const { io, err } = captureIo();
    const runner = makeRunner({
      invoke: vi.fn().mockRejectedValue(new Error("not found")),
    });
    const code = await run(["run", "echo", "{}"], depsFor(runner), io);
    expect(code).toBe(1);
    expect(err.join("\n")).toMatch(/invoke failed: not found/);
  });

  describe("what the dependencies hold open", () => {
    it.each([
      ["list"],
      ["run", "echo", "{}"],
      ["register", "skill/echo"],
      ["approve", "01960000-0000-7000-8000-000000000001"],
      ["deny", "01960000-0000-7000-8000-000000000001"],
      ["rollback", "echo", "abc1234"],
      ["deregister", "echo"],
    ])("is closed once `%s` returns", async (...argv) => {
      const { io } = captureIo();
      const deps = depsFor(
        makeRunner({
          invoke: vi.fn().mockResolvedValue(err({ kind: "not_found", name: "echo" })),
          register: vi.fn().mockResolvedValue({ name: "echo", status: "rejected", errors: [] }),
          approveDeploy: vi
            .fn()
            .mockResolvedValue({ name: "echo", status: "rejected", errors: [] }),
          denyDeploy: vi.fn().mockResolvedValue(ok(undefined)),
          rollback: vi.fn().mockResolvedValue({ name: "echo", status: "rejected", errors: [] }),
          deregister: vi.fn().mockResolvedValue({ kind: "deregistered", name: "echo" }),
        }),
      );

      await run(argv, deps, io);

      expect(deps.close).toHaveBeenCalledTimes(1);
    });

    it("is closed when the command throws after the client was built, and the throw reaches the caller", async () => {
      const { io } = captureIo();
      const order: string[] = [];
      const deps = depsFor(
        makeRunner({
          register: vi.fn(async () => {
            order.push("register built the client, then threw");
            throw new Error("git failed");
          }),
        }),
      );
      deps.close.mockImplementation(async () => {
        order.push("closed");
      });

      await expect(run(["register", "skill/echo"], deps, io)).rejects.toThrow("git failed");

      expect(order).toEqual(["register built the client, then threw", "closed"]);
    });
  });

  describe("register / approve / deny / rollback / deregister subcommands", () => {
    it("`register <branch>` calls runner.register and exits 0 on live", async () => {
      const { io, out } = captureIo();
      const register = vi.fn().mockResolvedValue({
        name: "echo",
        riskTier: "notify",
        status: "live",
        gitSha: "abc",
      });
      const code = await run(["register", "skill/echo"], depsFor(makeRunner({ register })), io);
      expect(register).toHaveBeenCalledWith({ branch: "skill/echo", origin: { kind: "owner" } });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain('"status": "live"');
    });

    it("`register` exits 1 on rejected", async () => {
      const { io } = captureIo();
      const register = vi.fn().mockResolvedValue({
        name: "",
        riskTier: "notify",
        status: "rejected",
        gitSha: "",
        errors: ["non_fast_forward"],
      });
      const code = await run(["register", "x"], depsFor(makeRunner({ register })), io);
      expect(code).toBe(1);
    });

    it("`register` without branch exits 2", async () => {
      const { io, err } = captureIo();
      const code = await run(["register"], depsFor(makeRunner()), io);
      expect(code).toBe(2);
      expect(err.join("\n")).toMatch(/No value provided for branch/);
    });

    it("`approve <pendingId>` calls runner.approveDeploy and exits 0 on live", async () => {
      const { io } = captureIo();
      const approveDeploy = vi.fn().mockResolvedValue({
        name: "echo",
        riskTier: "approve",
        status: "live",
        gitSha: "abc",
      });
      const code = await run(["approve", "deploy-1"], depsFor(makeRunner({ approveDeploy })), io);
      expect(approveDeploy).toHaveBeenCalledWith({
        pendingId: "deploy-1",
        origin: { kind: "owner" },
      });
      expect(code).toBe(0);
    });

    it("`deny <pendingId> reason words` joins reason and exits 0", async () => {
      const { io, out } = captureIo();
      const denyDeploy = vi.fn().mockResolvedValue(ok(undefined));
      const code = await run(
        ["deny", "deploy-1", "looks", "sketchy"],
        depsFor(makeRunner({ denyDeploy })),
        io,
      );
      expect(denyDeploy).toHaveBeenCalledWith({
        pendingId: "deploy-1",
        reason: "looks sketchy",
      });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain('"reason": "looks sketchy"');
    });

    it("`deny` of an unknown id exits 1 naming the miss, and prints no denial", async () => {
      const { io, out, err: stderr } = captureIo();
      const denyDeploy = vi
        .fn()
        .mockResolvedValue(err({ kind: "not_found", pendingId: "deploy-404" }));
      const code = await run(["deny", "deploy-404"], depsFor(makeRunner({ denyDeploy })), io);
      expect(code).toBe(1);
      expect(stderr.join("\n")).toMatch(/deny failed: deploy not found: deploy-404/);
      expect(out).toEqual([]);
    });

    it("`deny` of a resolved deploy exits 1 naming its status", async () => {
      const { io, out, err: stderr } = captureIo();
      const denyDeploy = vi
        .fn()
        .mockResolvedValue(err({ kind: "not_pending", pendingId: "deploy-1", status: "live" }));
      const code = await run(["deny", "deploy-1"], depsFor(makeRunner({ denyDeploy })), io);
      expect(code).toBe(1);
      expect(stderr.join("\n")).toMatch(
        /deny failed: deploy deploy-1 is not pending: status is 'live'/,
      );
      expect(out).toEqual([]);
    });

    it("`rollback <name> <sha>` calls runner.rollback", async () => {
      const { io } = captureIo();
      const rollback = vi.fn().mockResolvedValue({
        name: "echo",
        riskTier: "notify",
        status: "live",
        gitSha: "older",
      });
      const code = await run(["rollback", "echo", "older"], depsFor(makeRunner({ rollback })), io);
      expect(rollback).toHaveBeenCalledWith({
        name: "echo",
        toGitSha: "older",
        origin: { kind: "owner" },
      });
      expect(code).toBe(0);
    });

    it("`deregister <name>` calls runner.deregister and surfaces the disabled status", async () => {
      const { io, out } = captureIo();
      const deregister = vi.fn().mockResolvedValue({ kind: "deregistered", name: "echo" });
      const code = await run(["deregister", "echo"], depsFor(makeRunner({ deregister })), io);
      expect(deregister).toHaveBeenCalledWith({ name: "echo" });
      expect(code).toBe(0);
      expect(out.join("\n")).toContain('"status": "disabled"');
    });

    it("`deregister <name>` exits 1 on rejected:not_found", async () => {
      const { io, err } = captureIo();
      const deregister = vi
        .fn()
        .mockResolvedValue({ kind: "rejected", name: "ghost", reason: "not_found" });
      const code = await run(["deregister", "ghost"], depsFor(makeRunner({ deregister })), io);
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("skill not found: ghost");
    });
  });

  it("printed JSON output is valid (round-trips through JSON.parse)", async () => {
    const { io, out } = captureIo();
    const runner = makeRunner({
      invoke: vi.fn().mockResolvedValue(
        ok({
          runId: "r",
          status: "success",
          output: { nested: { deep: [1, 2, 3] } },
        }),
      ),
    });
    await run(["run", "echo", "{}"], depsFor(runner), io);
    const last = out.join("\n");
    // The pretty-printed JSON spans multiple lines; reparse.
    expect(() => JSON.parse(last)).not.toThrow();
  });

  it("`approve` without pendingId exits 2 naming the missing argument", async () => {
    const { io, err } = captureIo();
    const code = await run(["approve"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/No value provided for pendingId/);
  });

  it("`approve` refuses a flag in place of the pendingId", async () => {
    const { io, err } = captureIo();
    const approveDeploy = vi.fn();
    const code = await run(["approve", "--", "--all"], depsFor(makeRunner({ approveDeploy })), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/expected a value, got the flag "--all"/);
    expect(approveDeploy).not.toHaveBeenCalled();
  });

  it("`approve` exits 1 when runner.approveDeploy returns rejected", async () => {
    const { io } = captureIo();
    const approveDeploy = vi
      .fn()
      .mockResolvedValue({ status: "rejected", reason: "schema_mismatch" });
    const code = await run(["approve", "p-1"], depsFor(makeRunner({ approveDeploy })), io);
    expect(code).toBe(1);
  });

  it("`deny` without pendingId exits 2 naming the missing argument", async () => {
    const { io, err } = captureIo();
    const code = await run(["deny"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/No value provided for pendingId/);
  });

  it("`deny` without reason words emits reason=null in the JSON", async () => {
    const { io, out } = captureIo();
    const denyDeploy = vi.fn().mockResolvedValue(ok(undefined));
    const code = await run(["deny", "p-1"], depsFor(makeRunner({ denyDeploy })), io);
    expect(code).toBe(0);
    expect(denyDeploy).toHaveBeenCalledWith({ pendingId: "p-1" });
    expect(out.join("\n")).toContain('"reason": null');
  });

  it("`rollback` without args exits 2 naming the missing argument", async () => {
    const { io, err } = captureIo();
    const code = await run(["rollback"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/No value provided for name/);
  });

  it("`rollback` with only one arg exits 2", async () => {
    const { io, err } = captureIo();
    const code = await run(["rollback", "echo"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/No value provided for toGitSha/);
  });

  it("`rollback` exits 1 when runner.rollback returns rejected", async () => {
    const { io } = captureIo();
    const rollback = vi.fn().mockResolvedValue({ status: "rejected", reason: "git_sha_not_known" });
    const code = await run(["rollback", "echo", "sha"], depsFor(makeRunner({ rollback })), io);
    expect(code).toBe(1);
  });

  it("`deregister` without name exits 2 naming the missing argument", async () => {
    const { io, err } = captureIo();
    const code = await run(["deregister"], depsFor(makeRunner()), io);
    expect(code).toBe(2);
    expect(err.join("\n")).toMatch(/No value provided for name/);
  });

  it("`rotate-egress-ca` says when the new CA is used", async () => {
    const { io, out } = captureIo();
    const deps = depsFor(makeRunner());
    deps.rotateEgressCa.mockResolvedValue(ok({ generation: 2 }));

    expect(await run(["rotate-egress-ca"], deps, io)).toBe(0);
    expect(out.join("\n")).toMatch(/generation 2 minted; restart `cogmo serve`/);
    expect(deps.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no_ca", /no CA yet/],
    ["rotation_pending", /restart `cogmo serve` first/],
  ] as const)("`rotate-egress-ca` exits 1 on %s", async (kind, why) => {
    const { io, err: errors } = captureIo();
    const deps = depsFor(makeRunner());
    deps.rotateEgressCa.mockResolvedValue(err({ kind }));

    expect(await run(["rotate-egress-ca"], deps, io)).toBe(1);
    expect(errors.join("\n")).toMatch(why);
  });

  describe("`egress-check`", () => {
    /** Run it over `checked`; loading the runner's dependencies, with their sandbox, fails the test. */
    async function check(checked: Awaited<ReturnType<EgressCheckCliDeps["checkEgress"]>>) {
      const { io, out, err: errors } = captureIo();
      const loadDeps = async () => {
        throw new Error("the runner's dependencies loaded");
      };
      const cli = skillsCli(io, loadDeps, async () => ({ checkEgress: async () => checked }));
      const code = await runCli(cli, ["egress-check"], io);
      return { code, out: out.join("\n"), errors: errors.join("\n") };
    }

    it("exits 0 on findings, naming the skills that have some and what it cannot see", async () => {
      const { code, out, errors } = await check(
        ok([
          { name: "offline", findings: ok([{ kind: "no_network_block" }]) },
          { name: "quiet", findings: ok([]) },
        ]),
      );
      expect(code).toBe(0);
      expect(out).toMatch(/^offline\n {2}SKILL\.md: no `network:` block/);
      expect(out).not.toContain("quiet");
      expect(out).toContain("2 checked, 1 with findings, 0 unreadable");
      expect(out).toMatch(/hosts built at run time and what a dependency does are not seen/);
      expect(out).toMatch(
        /Where COGMO_SKILLS_EGRESS_DIR is set, the egress proxy is the only way out/,
      );
      expect(errors).toBe("");
    });

    it.each([
      [{ kind: "commit_not_found" }, /mail: not checked: its deployed commit is not in/],
      [{ kind: "missing_file", file: "skill.py" }, /mail: not checked: .* has no skill\.py/],
      [
        { kind: "read_failed", detail: "git show failed:\nfatal: bad object" },
        /mail: not checked: git show failed: fatal: bad object$/m,
      ],
      [{ kind: "invalid_manifest", issues: ["tier: bad"] }, /invalid SKILL\.md: tier: bad/],
    ] as const)("exits 1 on a skill it could not read: %j", async (error, why) => {
      const { code, out, errors } = await check(
        ok([
          { name: "mail", findings: err(error) },
          { name: "offline", findings: ok([{ kind: "no_network_block" }]) },
        ]),
      );
      expect(code).toBe(1);
      expect(errors).toMatch(why);
      expect(out).toContain("1 checked, 1 with findings, 1 unreadable");
    });

    it.each([
      [{ kind: "repo_not_found", path: "/srv/skills" }, "no skills repo at /srv/skills"],
      [{ kind: "layout_not_recorded" }, "the skills repo is not set up; start `cogmo serve` once"],
    ] as const)("exits 1 when it cannot run: %j", async (error, why) => {
      const { code, errors } = await check(err(error));
      expect(code).toBe(1);
      expect(errors).toBe(`egress-check failed: ${why}`);
    });
  });
});

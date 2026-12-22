import { err, ok, type Result } from "neverthrow";
import { beforeEach, describe, expect, it, type Mock, vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import { grantOf } from "../../test/container-egress.js";
import type { ContainerEgress } from "../egress/container-egress.js";
import type { RegisterEgressDeps } from "../egress/register-egress-down.js";
import type { SkillEgressStore } from "../store/egress.js";
import { type RegisterEgress, withRegisterEgress } from "./with-register-egress.js";

const ID = "0190a5f0-0000-7000-8000-000000000001";
const TIP = { skillName: "echo", tipSha: "a".repeat(40) };
const INSTALL_GRANT = grantOf({ class: "verify_install", registerSessionId: ID });
const CODE_GRANT = grantOf({ class: "verify_code", registerSessionId: ID });
const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

let store: MockProxy<SkillEgressStore>;
let containers: MockProxy<ContainerEgress>;
let listenerId: Mock<RegisterEgressDeps["listenerId"]>;
let deps: RegisterEgressDeps;

beforeEach(() => {
  store = mock<SkillEgressStore>();
  store.insertRegisterSession.mockResolvedValue(ID);
  store.startRegisterCode.mockResolvedValue(true);
  store.endRegisterSession.mockResolvedValue(true);
  store.getEgressRegisterSession.mockResolvedValue({ kind: "admitted", ...TIP });
  containers = mock<ContainerEgress>();
  containers.activeCaGeneration.mockResolvedValue(1);
  containers.healthy.mockResolvedValue(true);
  containers.grant.mockImplementation((subject) =>
    subject.class === "verify_install" ? INSTALL_GRANT : CODE_GRANT,
  );
  listenerId = vi.fn(async () => "listener-1");
  deps = { runInTx, store, containers, listenerId };
});

const run = (checks: (egress: RegisterEgress) => Promise<Result<string, string>>) =>
  withRegisterEgress(deps, TIP, ({ kind }) => `unavailable: ${kind}`, checks);

/** Has the proxy answer, once `change` has happened. */
const answersAfter = (change: () => void) =>
  containers.healthy.mockImplementation(async () => {
    change();
    return true;
  });

describe("withRegisterEgress", () => {
  it("gives each phase its own credential, and ends the session once the checks have", async () => {
    const seen: unknown[] = [];

    const ran = await run(async ({ installGrant, startCode }) => {
      seen.push(installGrant);
      expect(store.startRegisterCode).not.toHaveBeenCalled();
      seen.push((await startCode())._unsafeUnwrap());
      expect(store.endRegisterSession).not.toHaveBeenCalled();
      return ok("passed");
    });

    expect(ran._unsafeUnwrap()).toBe("passed");
    expect(seen).toEqual([INSTALL_GRANT, CODE_GRANT]);
    expect(store.insertRegisterSession).toHaveBeenCalledExactlyOnceWith(expect.anything(), TIP);
    expect(store.startRegisterCode).toHaveBeenCalledExactlyOnceWith(expect.anything(), ID);
    expect(store.endRegisterSession).toHaveBeenCalledExactlyOnceWith(expect.anything(), ID);
  });

  it.each([
    ["has no CA yet", () => containers.activeCaGeneration.mockResolvedValue(null), "no_active_ca"],
    ["does not answer", () => containers.healthy.mockResolvedValue(false), "no_answer"],
    ["has no live listener", () => listenerId.mockResolvedValue(null), "no_listener"],
    [
      "is taken over as it answers",
      () => answersAfter(() => listenerId.mockResolvedValue("listener-2")),
      "proxy_replaced",
    ],
    [
      "loses its listener as it answers",
      () => answersAfter(() => listenerId.mockResolvedValue(null)),
      "proxy_replaced",
    ],
    [
      "has its CA rotated as it answers",
      () => answersAfter(() => containers.activeCaGeneration.mockResolvedValue(2)),
      "ca_rotated",
    ],
  ])("starts no check while the proxy %s", async (_what, arrange, kind) => {
    arrange();
    const checks = vi.fn(async () => ok("passed"));

    expect((await run(checks))._unsafeUnwrapErr()).toBe(`unavailable: ${kind}`);
    expect(checks).not.toHaveBeenCalled();
    expect(store.insertRegisterSession).not.toHaveBeenCalled();
  });

  it("keeps a refusal the proxy had no part in", async () => {
    expect((await run(async () => err("lint_failed")))._unsafeUnwrapErr()).toBe("lint_failed");
  });

  it("reads a refusal met while the proxy is down as the proxy's", async () => {
    const ran = await run(async () => {
      containers.healthy.mockResolvedValue(false);
      return err("resolver_failed");
    });

    expect(ran._unsafeUnwrapErr()).toBe("unavailable: no_answer");
    expect(store.endRegisterSession).toHaveBeenCalledOnce();
  });

  it.each([
    ["the CA was rotated", () => containers.activeCaGeneration.mockResolvedValue(2), "ca_rotated"],
    [
      "another process took over",
      () => listenerId.mockResolvedValue("listener-2"),
      "proxy_replaced",
    ],
    [
      "another process takes over as it answers",
      () => answersAfter(() => listenerId.mockResolvedValue("listener-2")),
      "proxy_replaced",
    ],
  ])(
    "reads a refusal met while %s as the proxy's, once it is up again",
    async (_what, change, kind) => {
      const ran = await run(async () => {
        change();
        return err("resolver_failed");
      });

      expect(ran._unsafeUnwrapErr()).toBe(`unavailable: ${kind}`);
    },
  );

  it("reads a refusal met after the phase it was in ran out as the proxy's", async () => {
    const ran = await run(async ({ startCode }) => {
      await startCode();
      store.getEgressRegisterSession.mockResolvedValue({ kind: "not_admitted" });
      return err("tests_failed");
    });

    expect(ran._unsafeUnwrapErr()).toBe("unavailable: credential_refused");
    expect(store.getEgressRegisterSession).toHaveBeenCalledExactlyOnceWith(expect.anything(), {
      phase: "register_code",
      registerSessionId: ID,
    });
  });

  it("gives no code credential to a session that is no longer installing", async () => {
    store.startRegisterCode.mockResolvedValue(false);

    const ran = await run(async ({ startCode }) =>
      (await startCode()).map(() => "code ran").mapErr(({ kind }) => `refused: ${kind}`),
    );

    expect(ran._unsafeUnwrapErr()).toBe("refused: install_phase_over");
  });

  it("ends the session when the checks throw, and lets a failed end stand aside", async () => {
    await expect(
      run(async () => {
        throw new Error("a bug");
      }),
    ).rejects.toThrow("a bug");
    expect(store.endRegisterSession).toHaveBeenCalledOnce();

    store.endRegisterSession.mockRejectedValue(new Error("database down"));
    expect((await run(async () => ok("passed")))._unsafeUnwrap()).toBe("passed");
  });

  it.each([
    ["passed", ok("passed")],
    ["refused the tip", err("lint_failed")],
  ])("keeps the outcome of checks that %s when the session had ended", async (_what, outcome) => {
    store.endRegisterSession.mockResolvedValue(false);

    expect(await run(async () => outcome)).toEqual(outcome);
  });

  it("gives the checks no credential without the proxy, and keeps no session", async () => {
    const ran = await withRegisterEgress(
      undefined,
      TIP,
      ({ kind }) => kind,
      async ({ installGrant, startCode }) =>
        ok([installGrant, (await startCode())._unsafeUnwrap()]),
    );

    expect(ran._unsafeUnwrap()).toEqual([undefined, undefined]);
  });
});

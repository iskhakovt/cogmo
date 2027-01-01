import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { EgressRegisterSession } from "../store/egress.js";
import type { EgressRun } from "../store/index.js";
import { admitEgress } from "./admission.js";
import type { EgressSubject } from "./credential.js";
import type { SkillEgressPolicy } from "./load-skill-egress.js";

const subject = { class: "run", runId: "0190a5f0-0000-7000-8000-000000000001" } as const;
const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const RUN_ID = subject.runId;
const populate = { class: "populate", runId: RUN_ID } as const;
const admitted: EgressRun = { kind: "admitted", skillName: "s", gitSha: "abc", shadow: true };
const container = {
  allow: ["api.test"],
  tier: "container",
  bound: [
    { name: "key", binding: { destination: "https://api.test", location: "query", query: "k" } },
  ],
} as const;

function admit(
  run: EgressRun,
  loadPolicy = vi.fn(async (): Promise<SkillEgressPolicy> => container),
  session: EgressRegisterSession = { kind: "missing" },
) {
  const getEgressRun = vi.fn(async () => run);
  const getEgressRegisterSession = vi.fn(async (): Promise<EgressRegisterSession> => session);
  const deps = {
    runInTx,
    runs: { getEgressRun },
    registerSessions: { getEgressRegisterSession },
    loadPolicy,
  };
  return {
    getEgressRun,
    getEgressRegisterSession,
    loadPolicy,
    once: (as: EgressSubject = subject) => admitEgress(deps, as),
  };
}

describe("admitEgress", () => {
  it("admits a run in flight to the hosts of the skill at the run's sha", async () => {
    const { once, loadPolicy } = admit(admitted);

    expect(await once()).toEqual({
      kind: "admitted",
      subject,
      allow: ["api.test"],
      limits: "container_run",
      shadow: true,
      bound: container.bound,
    });
    expect(loadPolicy).toHaveBeenCalledWith("s", "abc");
  });

  it("holds a wasm-tier run to ctx.http's limits", async () => {
    const { once } = admit(
      admitted,
      vi.fn(async (): Promise<SkillEgressPolicy> => ({ ...container, tier: "wasm" })),
    );

    expect(await once()).toMatchObject({ limits: "run" });
  });

  it("admits a populate to the package index alone, whatever its skill lists", async () => {
    const { once, getEgressRun, loadPolicy } = admit(admitted);

    expect(await once(populate)).toEqual({
      kind: "admitted",
      subject: populate,
      allow: ["pypi.org:443", "files.pythonhosted.org:443"],
      limits: "populate",
      shadow: false,
      bound: [],
    });
    expect(getEgressRun).toHaveBeenCalledWith(expect.anything(), populate);
    expect(loadPolicy).not.toHaveBeenCalled();
  });

  it("reads the run again for every request", async () => {
    const { once, getEgressRun } = admit(admitted);
    await once();
    getEgressRun.mockResolvedValue({ kind: "not_admitted" });

    expect(await once()).toEqual({ kind: "revoked", subject });
  });

  it("treats a run that does not exist as no credential", async () => {
    expect(await admit({ kind: "missing" }).once()).toEqual({ kind: "missing" });
  });

  it("fails when the allowlist cannot be read, so the gate refuses", async () => {
    const { once } = admit(
      admitted,
      vi.fn(async () => {
        throw new Error("no such commit");
      }),
    );

    await expect(once()).rejects.toThrow();
  });
});

describe("admitEgress, for a register's session", () => {
  const install = { class: "verify_install", registerSessionId: RUN_ID } as const;
  const code = { class: "verify_code", registerSessionId: RUN_ID } as const;
  const session: EgressRegisterSession = { kind: "admitted", skillName: "s", tipSha: "tip" };
  const register = (stands: EgressRegisterSession) => admit({ kind: "missing" }, undefined, stands);

  it("forwards an install to the package index alone, under a populate's limits", async () => {
    const { once, getEgressRun, getEgressRegisterSession, loadPolicy } = register(session);

    expect(await once(install)).toEqual({
      kind: "admitted",
      subject: install,
      allow: ["pypi.org:443", "files.pythonhosted.org:443"],
      limits: "populate",
      shadow: false,
      bound: [],
    });
    expect(getEgressRegisterSession).toHaveBeenCalledWith(expect.anything(), {
      phase: "register_install",
      registerSessionId: RUN_ID,
    });
    expect(getEgressRun).not.toHaveBeenCalled();
    expect(loadPolicy).not.toHaveBeenCalled();
  });

  it("only shadows the skill's code, at the hosts of its manifest at the tip", async () => {
    const { once, getEgressRegisterSession, loadPolicy } = register(session);

    expect(await once(code)).toEqual({ kind: "shadow_only", subject: code, allow: ["api.test"] });
    expect(getEgressRegisterSession).toHaveBeenCalledWith(expect.anything(), {
      phase: "register_code",
      registerSessionId: RUN_ID,
    });
    expect(loadPolicy).toHaveBeenCalledWith("s", "tip");
  });

  it("reads the session again for every request", async () => {
    const { once, getEgressRegisterSession } = register(session);
    await once(install);
    getEgressRegisterSession.mockResolvedValue({ kind: "not_admitted" });

    expect(await once(install)).toEqual({ kind: "revoked", subject: install });
  });

  it("treats a session that does not exist as no credential", async () => {
    expect(await register({ kind: "missing" }).once(code)).toEqual({ kind: "missing" });
  });
});

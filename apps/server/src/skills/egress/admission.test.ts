import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { EgressRun } from "../store/egress.js";
import { admitEgress } from "./admission.js";
import type { EgressSubject } from "./credential.js";
import type { SkillEgressPolicy } from "./load-skill-egress.js";

const subject = { class: "run", runId: "0190a5f0-0000-7000-8000-000000000001" } as const;
const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const RUN_ID = subject.runId;
const populate = { class: "populate", runId: RUN_ID } as const;
const admitted: EgressRun = { kind: "admitted", skillName: "s", gitSha: "abc", shadow: true };
const container = { allow: ["api.test"], tier: "container" } as const;

function admit(
  run: EgressRun,
  loadPolicy = vi.fn(async (): Promise<SkillEgressPolicy> => container),
) {
  const getEgressRun = vi.fn(async () => run);
  const deps = { runInTx, store: { getEgressRun }, loadPolicy };
  return {
    getEgressRun,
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

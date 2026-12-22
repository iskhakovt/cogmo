import { describe, expect, it, vi } from "vitest";
import type { Transactor } from "../../db/index.js";
import type { EgressRun } from "../store/egress.js";
import { admitEgress } from "./admission.js";

const subject = { class: "run", runId: "0190a5f0-0000-7000-8000-000000000001" } as const;
const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);
const inFlight: EgressRun = { kind: "in_flight", skillName: "s", gitSha: "abc", shadow: true };

function admit(run: EgressRun, loadAllow = vi.fn(async () => ["api.test"])) {
  const getEgressRun = vi.fn(async () => run);
  const deps = { runInTx, store: { getEgressRun }, loadAllow };
  return { getEgressRun, loadAllow, once: () => admitEgress(deps, subject) };
}

describe("admitEgress", () => {
  it("admits a run in flight to the hosts of the skill at the run's sha", async () => {
    const { once, loadAllow } = admit(inFlight);

    expect(await once()).toEqual({ kind: "admitted", subject, allow: ["api.test"], shadow: true });
    expect(loadAllow).toHaveBeenCalledWith("s", "abc");
  });

  it("reads the run again for every request", async () => {
    const { once, getEgressRun } = admit(inFlight);
    await once();
    getEgressRun.mockResolvedValue({ kind: "not_in_flight" });

    expect(await once()).toEqual({ kind: "revoked", subject });
  });

  it("treats a run that does not exist as no credential", async () => {
    expect(await admit({ kind: "missing" }).once()).toEqual({ kind: "missing" });
  });

  it("fails when the allowlist cannot be read, so the gate refuses", async () => {
    const { once } = admit(
      inFlight,
      vi.fn(async () => {
        throw new Error("no such commit");
      }),
    );

    await expect(once()).rejects.toThrow();
  });
});

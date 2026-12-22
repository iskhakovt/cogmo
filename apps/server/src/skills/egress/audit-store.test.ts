import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import { createEgressAudit } from "./audit-store.js";
import { mintEgressCredential } from "./credential.js";
import { IssuedSecrets } from "./issued-secrets.js";

const subject = { class: "run", runId: "r1" } as const;
const target = { method: "POST", origin: "https://api.test", path: "/key/send" };
const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

function setup(inTx: Transactor = runInTx) {
  const store = mock<SkillEgressStore>();
  store.beginEgress.mockResolvedValue("row");
  const issued = new IssuedSecrets();
  issued.open("r1");
  issued.issue("r1", "key");
  return { store, issued, audit: createEgressAudit({ runInTx: inTx, store, issued }) };
}

const row = (requestBytes: number) => ({
  runId: "r1",
  credentialClass: "run",
  method: "POST",
  origin: "https://api.test",
  path: "/{{raw}}/send",
  requestBytes,
});

describe("createEgressAudit", () => {
  it("begins a pending row without the run's secret in its path", async () => {
    const { store, audit } = setup();

    expect(await audit.begin({ subject, target, requestBytes: 4 })).toBe("row");
    expect(store.beginEgress).toHaveBeenCalledWith(expect.anything(), row(4));
  });

  it("masks an egress credential the skill put in its request", async () => {
    const { store, audit } = setup();
    const credential = mintEgressCredential(new Uint8Array(32).fill(1), {
      class: "run",
      runId: "0190a5f0-0000-7000-8000-000000000001",
    });

    await audit.refused({
      subject,
      target: {
        method: credential,
        origin: `https://${credential.toLowerCase()}.test`,
        path: `/${credential}/${credential.replaceAll(".", "%2E")}-key`,
      },
      reason: "host_not_allowed",
    });

    expect(store.insertEndedEgress).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        method: "[egress credential]",
        origin: "https://[egress credential].test",
        path: "/[egress credential]/[egress credential]-{{raw}}",
      }),
      expect.anything(),
    );
  });

  it("redacts by what the run holds at the call, though its transaction starts after it ended", async () => {
    const free = Promise.withResolvers<void>();
    const { store, issued, audit } = setup(async (cb) => {
      await free.promise;
      return runInTx(cb);
    });
    const writes = [
      audit.begin({ subject, target, requestBytes: 0 }),
      audit.refused({ subject, target, reason: "host_not_allowed" }),
      audit.shadowed({ subject, target }),
    ];
    issued.close("r1");
    free.resolve();
    await Promise.all(writes);

    expect(store.beginEgress).toHaveBeenCalledWith(expect.anything(), row(0));
    expect(store.insertEndedEgress.mock.calls.map(([, written]) => written)).toEqual([
      row(0),
      row(0),
    ]);
  });

  it("completes a row with how the request ended", async () => {
    const { store, audit } = setup();
    await audit.complete("row", { kind: "forwarded", status: 200, responseBytes: 5 });
    await audit.complete("row", {
      kind: "denied",
      reason: "blocked_address",
      status: null,
      responseBytes: 0,
    });

    expect(store.completeEgress.mock.calls.map(([, id, end]) => [id, end])).toEqual([
      ["row", { outcome: "forwarded", status: 200, responseBytes: 5 }],
      [
        "row",
        {
          outcome: "denied",
          failureReason: "blocked_address",
          status: null,
          responseBytes: 0,
        },
      ],
    ]);
  });

  it("records a refused and a shadowed request at their outcome", async () => {
    const { store, audit } = setup();
    await audit.refused({ subject, target, reason: "host_not_allowed" });
    await audit.shadowed({ subject, target });

    expect(store.insertEndedEgress.mock.calls.map(([, request, end]) => [request, end])).toEqual([
      [
        row(0),
        {
          outcome: "denied",
          failureReason: "host_not_allowed",
          status: null,
          responseBytes: 0,
        },
      ],
      [row(0), { outcome: "shadowed", status: 202, responseBytes: 17 }],
    ]);
  });
});

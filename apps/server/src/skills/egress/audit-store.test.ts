import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import type { Transactor } from "../../db/index.js";
import type { SkillEgressStore } from "../store/egress.js";
import { createEgressAudit } from "./audit-store.js";
import { mintEgressCredential } from "./credential.js";
import { IssuedSecrets } from "./issued-secrets.js";

const KEY = new Uint8Array(32).fill(1);
const subject = { class: "run", runId: "r1" } as const;
const target = { method: "POST", origin: "https://api.test", path: "/key/send" };
const runInTx: Transactor = (cb) => cb({ __mockTx: true } as never);

function setup(inTx: Transactor = runInTx) {
  const store = mock<SkillEgressStore>();
  store.beginEgress.mockResolvedValue("row");
  const issued = new IssuedSecrets();
  issued.open("r1");
  issued.issue("r1", "key");
  return {
    store,
    issued,
    audit: createEgressAudit({ runInTx: inTx, store, issued, credentialKey: KEY }),
  };
}

const row = (requestBytes: number) => ({
  runId: "r1",
  credentialClass: "run",
  method: "POST",
  origin: "https://api.test",
  path: "/{{raw}}/send",
  requestBytes,
  bindings: null,
});

describe("createEgressAudit", () => {
  it("begins a pending row without the run's secret in its path", async () => {
    const { store, audit } = setup();

    expect(await audit.begin({ subject, target, requestBytes: 4, bindings: [] })).toBe("row");
    expect(store.beginEgress).toHaveBeenCalledWith(expect.anything(), row(4));
  });

  it("masks the run's credential in its path, and the secret beside it", async () => {
    const { store, audit } = setup();
    const credential = mintEgressCredential(KEY, subject);
    // Begins as an encoded credential does, and is not one.
    const lookalike = Buffer.from(`{"tags":["run.report.${"a".repeat(70)}"]}`).toString(
      "base64url",
    );

    await audit.refused({
      subject,
      target: { ...target, path: `/${credential}-key/${lookalike}-key` },
      reason: "host_not_allowed",
      bindings: [],
    });

    expect(store.insertEndedEgress).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ path: `/[egress credential]-{{raw}}/${lookalike}-{{raw}}` }),
      expect.anything(),
    );
  });

  it.each([
    subject,
    { class: "verify_install", registerSessionId: "0190a5f0-0000-7000-8000-000000000001" },
    { class: "verify_code", registerSessionId: "0190a5f0-0000-7000-8000-000000000001" },
  ] as const)(
    "masks a $class credential in the target of a refused CONNECT, recorded as sent",
    async (own) => {
      const { store, audit } = setup();

      await audit.refused({
        subject: own,
        target: { method: "CONNECT", origin: `${mintEgressCredential(KEY, own)}:443`, path: "" },
        reason: "host_not_allowed",
        bindings: [],
      });

      expect(store.insertEndedEgress).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ origin: "[egress credential]:443" }),
        expect.anything(),
      );
    },
  );

  it("keeps the run's secret out of a refused CONNECT's target too", async () => {
    const { store, issued, audit } = setup();
    const connect = { method: "CONNECT", origin: "key.evil.test:443", path: "" };

    await audit.refused({ subject, target: connect, reason: "host_not_allowed", bindings: [] });
    issued.close("r1");
    await audit.refused({ subject, target: connect, reason: "host_not_allowed", bindings: [] });

    expect(store.insertEndedEgress.mock.calls.map(([, { origin }]) => origin)).toEqual([
      "{{raw}}.evil.test:443",
      // Nobody here can tell what a run open elsewhere was issued.
      "key.evil.test:443",
    ]);
  });

  it("redacts by what the run holds at the call, though its transaction starts after it ended", async () => {
    const free = Promise.withResolvers<void>();
    const { store, issued, audit } = setup(async (cb) => {
      await free.promise;
      return runInTx(cb);
    });
    const writes = [
      audit.begin({ subject, target, requestBytes: 0, bindings: [] }),
      audit.refused({ subject, target, reason: "host_not_allowed", bindings: [] }),
      audit.shadowed({ subject, target, bindings: [] }),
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

  it("records a register's request under its session, without its credential", async () => {
    const { store, audit } = setup();
    const registerSessionId = "0190a5f0-0000-7000-8000-000000000001";
    const register = { class: "verify_code", registerSessionId } as const;
    const credential = mintEgressCredential(KEY, register);

    await audit.shadowed({
      subject: register,
      target: { ...target, path: `/key/${credential}` },
      bindings: [{ name: "api_key", use: "misuse" }],
    });

    expect(store.insertEndedEgress.mock.calls[0]?.[1]).toEqual({
      registerSessionId,
      credentialClass: "verify_code",
      method: "POST",
      origin: "https://api.test",
      path: "/key/[egress credential]",
      requestBytes: 0,
      bindings: [{ name: "api_key", use: "misuse" }],
    });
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
    await audit.refused({ subject, target, reason: "host_not_allowed", bindings: [] });
    await audit.shadowed({ subject, target, bindings: [] });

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

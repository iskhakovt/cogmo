/**
 * The Temporal boot check's probe against the pinned dev server: a namespace
 * that exists passes and hands back an open connection, and one that doesn't
 * fails the check by name.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { fileTemporal } from "../test/worker-temporal.js";
import { BootCheckError, independentProbeContext } from "./checks.js";
import { connectOrchestration } from "./temporal.js";

const PLAINTEXT = { TEMPORAL_TLS: false };

describe("connectOrchestration — real Temporal", () => {
  it("connects to a namespace that exists and returns the open connection", async () => {
    const { address, namespace } = fileTemporal();

    const temporal = await connectOrchestration(
      { address, namespace, tls: PLAINTEXT },
      independentProbeContext(),
    );

    try {
      expect(temporal.namespace).toBe(namespace);
      const described = await temporal.connection.workflowService.describeNamespace({ namespace });
      expect(described.namespaceInfo?.name).toBe(namespace);
    } finally {
      await temporal.close();
    }
  });

  it("fails the check naming a namespace the server doesn't have", async () => {
    const { address } = fileTemporal();
    const namespace = `missing-${randomUUID()}`;

    const checked = connectOrchestration(
      { address, namespace, tls: PLAINTEXT },
      independentProbeContext(),
    );

    await expect(checked).rejects.toThrow(BootCheckError);
    await expect(checked).rejects.toThrow(`no namespace "${namespace}"`);
  });
});

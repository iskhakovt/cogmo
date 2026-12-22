import { err, ok } from "neverthrow";
import { describe, expect, it } from "vitest";
import { mock } from "vitest-mock-extended";
import { fakeRunInTx } from "../../test/factories.js";
import type { CurrentCutover } from "../store/index.js";
import {
  type CheckNamespaceDeps,
  checkNamespace,
  describeOtherNamespace,
} from "./check-namespace.js";

function handover(status: CurrentCutover["status"]): CurrentCutover {
  return {
    id: "cutover-1",
    kind: "inngest_to_temporal",
    status,
    namespaceId: "namespace-1",
    createdAt: new Date("2026-12-08T12:00:00Z"),
  };
}

function check(current: CurrentCutover | undefined, namespaceId: string) {
  const store = mock<CheckNamespaceDeps["store"]>();
  store.findCurrentCutover.mockResolvedValue(current);
  return checkNamespace({ runInTx: fakeRunInTx, store }, namespaceId);
}

describe("checkNamespace", () => {
  it.each([
    ["no row", undefined],
    ["a rearming row that names it", handover("rearming")],
    ["a done row that names it", handover("done")],
  ])("passes with %s", async (_label, current) => {
    expect(await check(current, "namespace-1")).toEqual(ok(undefined));
  });

  it.each(["rearming", "done"] as const)(
    "refuses a namespace the %s row doesn't name, with both ids",
    async (status) => {
      expect(await check(handover(status), "namespace-2")).toEqual(
        err({ kind: "other_namespace", handedTo: "namespace-1", connectedTo: "namespace-2" }),
      );
    },
  );
});

it("describeOtherNamespace names both ids, both causes and the command", () => {
  const text = describeOtherNamespace({
    kind: "other_namespace",
    handedTo: "namespace-1",
    connectedTo: "namespace-2",
  });
  for (const part of [
    "namespace-1",
    "namespace-2",
    "TEMPORAL_ADDRESS",
    "TEMPORAL_NAMESPACE",
    "cogmo temporal rebuild",
  ]) {
    expect(text).toContain(part);
  }
});

import { ok } from "neverthrow";
import { describe, expect, it, vi } from "vitest";
import { type MockProxy, mock } from "vitest-mock-extended";
import { unavailable } from "./rejection.js";
import type { RefLookups, TaskVolumeRow } from "./types.js";
import { ownsVolumes, type VolumeOwnershipLookups } from "./volume-ownership.js";

const TASK_ID = "019d0000-0000-7000-8000-000000000001";
const INSTANCE_ID = "019d0000-0000-7000-8000-0000000000ff";

function row(lead: string, name: string): TaskVolumeRow {
  return {
    id: `019d0000-0000-7000-8000-0000000${lead}`,
    dockerId: name,
    rootTaskId: TASK_ID,
    instanceId: INSTANCE_ID,
  };
}

const ROWS = [row("0e001", "vol-a"), row("0e002", "vol-b")];
const LABELS = { "cogmo.root_task": TASK_ID, "cogmo.instance": INSTANCE_ID };
const ENDED = unavailable("ended");

/** Lookups over `ROWS` whose inspects answer each volume present, labelled for the task, running `during` first. */
function lookups(during: () => void): {
  lookups: VolumeOwnershipLookups;
  refs: MockProxy<RefLookups>;
} {
  const refs = mock<RefLookups>();
  refs.inspectVolume.mockImplementation(async () => {
    during();
    return ok({ kind: "present", labels: LABELS, inspect: {} });
  });
  return {
    lookups: {
      volumeRows: vi.fn(async () => ok(ROWS)),
      refs,
      volumeReaped: vi.fn(),
      requestSignal: new AbortController().signal,
      discardPending: () => false,
    },
    refs,
  };
}

describe("ownsVolumes", () => {
  it("passes its signal to each inspect and owns every volume while it stays live", async () => {
    const signal = new AbortController().signal;
    const { lookups: l, refs } = lookups(() => {});

    const owned = await ownsVolumes(l, {
      names: ["vol-a", "vol-b"],
      versionPrefix: "",
      held: { names: new Set(["vol-a", "vol-b"]) },
      signal,
      ended: ENDED,
    });

    expect(owned.isOk()).toBe(true);
    expect(refs.inspectVolume.mock.calls).toEqual([
      ["vol-a", "", signal],
      ["vol-b", "", signal],
    ]);
  });

  it("answers ended, inspecting no further, once its signal aborts between two sources", async () => {
    const controller = new AbortController();
    const { lookups: l, refs } = lookups(() => controller.abort());

    const owned = await ownsVolumes(l, {
      names: ["vol-a", "vol-b"],
      versionPrefix: "",
      held: { names: new Set(["vol-a", "vol-b"]) },
      signal: controller.signal,
      ended: ENDED,
    });

    expect(owned._unsafeUnwrapErr()).toBe(ENDED);
    expect(refs.inspectVolume).toHaveBeenCalledTimes(1);
  });

  it("answers ended once its signal aborts during the last source's inspect", async () => {
    const controller = new AbortController();
    const { lookups: l } = lookups(() => controller.abort());

    const owned = await ownsVolumes(l, {
      names: ["vol-a"],
      versionPrefix: "",
      held: { names: new Set(["vol-a"]) },
      signal: controller.signal,
      ended: ENDED,
    });

    expect(owned._unsafeUnwrapErr()).toBe(ENDED);
  });
});

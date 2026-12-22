/**
 * `Transport.pipelines.resolveGate` — the pipeline gate keyboard's entry
 * point. Identity before existence, the gate token against the gate the run
 * is actually parked on, and the emitted decision are the contracts; the run
 * store and Inngest client are mocked.
 */

import type { Inngest } from "inngest";
import { describe, expect, it, vi } from "vitest";
import { mock } from "vitest-mock-extended";
import { gateToken, type ParsedPipelineGateCallback } from "../../agent/pipeline/gate-keyboard.js";
import type {
  PipelineRunRow,
  PipelineRunStore,
  PipelineRunWithDefinition,
} from "../../agent/pipeline/store/index.js";
import {
  PLAN_GATE,
  parkedAt,
  pipelineRunRow,
  validPipelineDefinition,
} from "../../agent/pipeline/test-fixtures.js";
import type { Transactor } from "../../db/index.js";
import { expectDefined } from "../../test/assertions.js";
import { mockTransportStore } from "../../test/factories.js";
import { createPipelines } from "./pipelines.js";

const FAKE_TX = { __mockTx: true } as never;
const fakeRunInTx: Transactor = (cb) => cb(FAKE_TX);

const OWNER_HANDLE = "tg-owner";
const OTHER_HANDLE = "tg-other";
const OWNER_ID = "019d0000-0000-7000-8000-000000000001";
const OTHER_ID = "019d0000-0000-7000-8000-000000000002";
const RUN_ID = "019d0000-0000-7000-8000-0000000000aa";

/** The plan gate's button, in the form the keyboard posts unless named otherwise. */
const button = (
  action: "approve" | "cancel",
  gate: { form: "index" | "slug"; key: string } = { form: "index", key: `${RUN_ID}:1:0` },
): ParsedPipelineGateCallback => ({
  form: gate.form,
  runId: RUN_ID,
  action,
  token: gateToken(gate.key),
});

function loaded(overrides: Partial<PipelineRunRow> = {}): PipelineRunWithDefinition {
  return {
    run: pipelineRunRow({ ...parkedAt(PLAN_GATE, 0), id: RUN_ID, ...overrides }),
    definition: {
      id: "def-1",
      userId: OWNER_ID,
      name: "issue-to-pr",
      version: 1,
      sourceText: "source",
      compiled: validPipelineDefinition(),
      active: true,
      createdAt: new Date("2026-09-12T00:00:00Z"),
    },
  };
}

function makePipelines(opts: { runStore?: PipelineRunStore } = {}) {
  const transportStore = mockTransportStore();
  vi.mocked(transportStore.resolveUser).mockImplementation(async (_tx, _channelId, handle) => {
    if (handle === OWNER_HANDLE) return { userId: OWNER_ID };
    if (handle === OTHER_HANDLE) return { userId: OTHER_ID };
    return undefined;
  });
  // A plain spy for `send`: typing the whole client as a MockProxy<Inngest>
  // exceeds the compiler's instantiation depth.
  const send = vi.fn().mockResolvedValue({ ids: [] });
  const inngest = mock<Inngest>({ send });
  const pipelines = createPipelines({
    channelId: "ch-1",
    runInTx: fakeRunInTx,
    transportStore,
    inngest,
    pipelineRunStore: opts.runStore,
  });
  return { pipelines, send };
}

describe("Transport.pipelines.resolveGate", () => {
  it.each([
    ["approve", "approved"],
    ["cancel", "cancelled"],
  ] as const)(
    "%s by the owner emits gate.resolved as %s for the parked gate",
    async (action, decision) => {
      const runStore = mock<PipelineRunStore>();
      runStore.getRunWithDefinition.mockResolvedValue(loaded());
      const { pipelines, send } = makePipelines({ runStore });

      const result = await pipelines.resolveGate(button(action), OWNER_HANDLE);

      expect(result._unsafeUnwrap()).toEqual({
        runId: RUN_ID,
        pipelineName: "issue-to-pr",
        stageId: "plan-gate",
      });
      expect(send).toHaveBeenCalledTimes(1);
      const sent = expectDefined(send.mock.calls[0], "send call")[0];
      expect(sent).toMatchObject({
        name: "pipeline/gate.resolved",
        data: {
          runId: RUN_ID,
          gateKey: `${RUN_ID}:1:0`,
          conversationId: "conv-1",
          decision,
        },
      });
      // Keyed on the gate and the decision: a tap racing the gate's timeout,
      // or the other button, is a different event and still reaches the
      // resolver, whose conditional transition picks the winner.
      expect(sent).toMatchObject({
        id: `pipeline-gate-resolved-${RUN_ID}:1:0-${decision}`,
      });
    },
  );

  it("settles the gate it names from a button in the slug form", async () => {
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(loaded());
    const { pipelines, send } = makePipelines({ runStore });
    const tap = button("approve", { form: "slug", key: `${RUN_ID}:plan-gate:0` });

    expect((await pipelines.resolveGate(tap, OWNER_HANDLE)).isOk()).toBe(true);
    expect(send).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: `pipeline-gate-resolved-${RUN_ID}:1:0-approved` }),
    );
  });

  it("refuses a slug-form button of an earlier gate whose stage is named for the current index", async () => {
    // The earlier gate is named "1", and the run is parked at index 1.
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(loaded());
    const { pipelines, send } = makePipelines({ runStore });
    const tap = button("approve", { form: "slug", key: `${RUN_ID}:1:0` });

    expect((await pipelines.resolveGate(tap, OWNER_HANDLE))._unsafeUnwrapErr()).toMatchObject({
      code: "pipeline_gate_not_pending",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("refuses a keyboard from an earlier gate of the same run, without emitting", async () => {
    // The run is parked at a later gate; the tap comes from the plan gate's
    // leftover buttons.
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(
      loaded(parkedAt({ id: "sign-off", index: 2 }, 0)),
    );
    const { pipelines, send } = makePipelines({ runStore });

    const result = await pipelines.resolveGate(button("approve"), OWNER_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "pipeline_gate_not_pending",
      runId: RUN_ID,
      status: "waiting_gate",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects a tapper who does not own the pipeline, without emitting", async () => {
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(loaded());
    const { pipelines, send } = makePipelines({ runStore });

    const result = await pipelines.resolveGate(button("approve"), OTHER_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(send).not.toHaveBeenCalled();
  });

  it("rejects an unknown tapper before revealing whether the run exists", async () => {
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(undefined);
    const { pipelines } = makePipelines({ runStore });

    const result = await pipelines.resolveGate(button("approve"), "tg-unknown");

    expect(result._unsafeUnwrapErr()).toEqual({ code: "identity_rejected" });
    expect(runStore.getRunWithDefinition).not.toHaveBeenCalled();
  });

  it("answers a late tap with the run's actual status, without emitting", async () => {
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(loaded({ status: "cancelled" }));
    const { pipelines, send } = makePipelines({ runStore });

    const result = await pipelines.resolveGate(button("approve"), OWNER_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({
      code: "pipeline_gate_not_pending",
      runId: RUN_ID,
      status: "cancelled",
    });
    expect(send).not.toHaveBeenCalled();
  });

  it("reports an unknown run to a known user", async () => {
    const runStore = mock<PipelineRunStore>();
    runStore.getRunWithDefinition.mockResolvedValue(undefined);
    const { pipelines } = makePipelines({ runStore });

    const result = await pipelines.resolveGate(button("cancel"), OWNER_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "pipeline_run_not_found", runId: RUN_ID });
  });

  it("returns pipelines_disabled when no run store is wired", async () => {
    const { pipelines, send } = makePipelines();

    const result = await pipelines.resolveGate(button("approve"), OWNER_HANDLE);

    expect(result._unsafeUnwrapErr()).toEqual({ code: "pipelines_disabled" });
    expect(send).not.toHaveBeenCalled();
  });
});

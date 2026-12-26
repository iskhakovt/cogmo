/**
 * The skill draft's workflow and its sweep on the dev server
 * (design/skill-drafts.md → The workflow), over scripted activities: what a
 * pass does for each status, and what it waits for.
 */

import { randomUUID } from "node:crypto";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildSkillDraftWakeEvent } from "../../temporal/events.js";
import { FLOW_CAPS } from "../../temporal/flow/dispatcher.js";
import {
  deleteSchedules,
  type FlowHarness,
  recordHistory,
  runCronOnce,
  startFlowHarness,
  until,
} from "../../temporal/test/harness.js";
import { expectDefined } from "../../test/assertions.js";
import {
  SKILL_DRAFT_SWEEP_ID,
  type SkillDraftActivities,
  skillDraftFunctions,
} from "./draft-activities.js";
import type { DraftView } from "./read-draft.js";

/** What an activity finds or answers, in the order it is called; `lost` is out of attempts. */
interface Script {
  readDraft: (DraftView | "lost")[];
  postDraftCard?: (Awaited<ReturnType<SkillDraftActivities["postDraftCard"]>> | "lost")[];
  startDraftTask?: (Awaited<ReturnType<SkillDraftActivities["startDraftTask"]>> | "lost")[];
  settleDraftTask?: (Awaited<ReturnType<SkillDraftActivities["settleDraftTask"]>> | "lost")[];
  registerDraft?: (Awaited<ReturnType<SkillDraftActivities["registerDraft"]>> | "lost")[];
  settleDraftDeploy?: (Awaited<ReturnType<SkillDraftActivities["settleDraftDeploy"]>> | "lost")[];
  parkDraft?: (boolean | "lost")[];
  finishDraft?: ({ ok: true; value: undefined } | "lost")[];
}

const scripts = new Map<string, Script>();
const calls = new Map<string, string[]>();
const oweDraftWakes = vi.fn<SkillDraftActivities["oweDraftWakes"]>();

/** The next answer of `name` in the draft's script. */
function next<K extends keyof Script>(
  draftId: string,
  name: K,
): Exclude<NonNullable<Script[K]>[number], "lost"> {
  calls.set(draftId, [...(calls.get(draftId) ?? []), name]);
  const answers = expectDefined(scripts.get(draftId), "script")[name] ?? [];
  const answer: unknown = expectDefined(answers.shift(), `${name}'s answer`);
  if (answer === "lost") {
    throw ApplicationFailure.nonRetryable("planned failure", "planned failure");
  }
  // The script's own type, which indexing by a type parameter loses.
  return answer as Exclude<NonNullable<Script[K]>[number], "lost">;
}

const activities: SkillDraftActivities = {
  readDraft: async (id) => next(id, "readDraft"),
  postDraftCard: async (id) => next(id, "postDraftCard"),
  startDraftTask: async (id) => next(id, "startDraftTask"),
  settleDraftTask: async (id) => next(id, "settleDraftTask"),
  registerDraft: async (id) => next(id, "registerDraft"),
  settleDraftDeploy: async (id) => next(id, "settleDraftDeploy"),
  parkDraft: async ({ id }) => next(id, "parkDraft"),
  finishDraft: async (id) => next(id, "finishDraft"),
  oweDraftWakes,
};

let flow: FlowHarness;
const [, sweep] = skillDraftFunctions();

beforeAll(async () => {
  flow = await startFlowHarness(skillDraftFunctions(), FLOW_CAPS, {
    activities: { ...activities },
  });
});

afterAll(async () => {
  if (flow === undefined) return;
  await deleteSchedules(flow);
  await flow.close();
});

const DECIDING: DraftView = { kind: "deciding", cardOwed: false };
const ENDED: DraftView = { kind: "ended" };
const DONE = { ok: true, value: undefined } as const;

function draft(script: (at: { id: string; parkSeq: number; attempt: number }) => Script) {
  const id = randomUUID();
  scripts.set(id, script({ id, parkSeq: 1, attempt: 1 }));
  const callsOf = () => calls.get(id) ?? [];
  let wakes = 0;
  const run = flow.temporal.client.workflow.getHandle(`skill-draft:${id}`);
  const events = async () => (await run.fetchHistory()).events ?? [];
  return {
    callsOf,
    wake: async () => {
      const cause = { kind: "run", runId: `w${wakes++}` } as const;
      const event = buildSkillDraftWakeEvent({ draftId: id, cause });
      expect((await flow.dispatcher.emit([event])).isOk()).toBe(true);
    },
    /**
     * Resolves once the workflow has called this many activities and waits:
     * its last task scheduled no other.
     */
    waiting: async (count: number) => {
      await until(async () => {
        if (callsOf().length < count) return false;
        const last = (await events()).at(-1);
        return Boolean(
          last?.workflowTaskCompletedEventAttributes ?? last?.timerStartedEventAttributes,
        );
      }, 15_000);
      expect(callsOf()).toHaveLength(count);
    },
    /** The timed waits so far, in seconds. */
    timers: async () =>
      (await events())
        .map((e) => e.timerStartedEventAttributes?.startToFireTimeout?.seconds)
        .filter((seconds) => seconds !== undefined && seconds !== null)
        .map(Number),
    run,
  };
}

describe.concurrent("skillDraftWorkflow", () => {
  it("drives a draft from its spec card to live, waiting where its status waits", async () => {
    const d = draft((at) => ({
      readDraft: [
        { kind: "deciding", cardOwed: true },
        { kind: "unstarted", at: { ...at, status: "authoring" } },
        { kind: "unstarted", at: { ...at, status: "authoring" } },
        { kind: "writing", at: { ...at, status: "authoring" } },
        { kind: "writing", at: { ...at, status: "authoring" } },
        { kind: "registering", at: { ...at, status: "registering" } },
        { kind: "awaiting_approval", cardOwed: true },
        { kind: "awaiting_approval", cardOwed: false },
        ENDED,
      ],
      postDraftCard: ["posted", "posted"],
      startDraftTask: ["busy", "started"],
      settleDraftTask: ["running", "moved"],
      registerDraft: ["filed"],
      settleDraftDeploy: ["pending", "moved"],
      finishDraft: [DONE],
    }));

    await d.wake();
    await d.waiting(2);
    await d.wake();
    await d.waiting(4);
    await d.wake();
    await d.waiting(8);
    await d.wake();
    await d.waiting(15);
    await d.wake();
    await d.run.result();

    expect(d.callsOf()).toEqual([
      ...["readDraft", "postDraftCard"],
      ...["readDraft", "startDraftTask"],
      ...["readDraft", "startDraftTask"],
      ...["readDraft", "settleDraftTask"],
      ...["readDraft", "settleDraftTask"],
      ...["readDraft", "registerDraft"],
      ...["readDraft", "settleDraftDeploy", "postDraftCard"],
      ...["readDraft", "settleDraftDeploy"],
      ...["readDraft", "finishDraft"],
    ]);
    // The busy repo, then the running task.
    expect(await d.timers()).toEqual([300, 120]);
    await recordHistory(flow, "skill-draft", d.run.workflowId, null);
  });

  it("parks a draft whose stage is out of attempts, and waits for its owner", async () => {
    const d = draft((at) => ({
      readDraft: [
        { kind: "registering", at: { ...at, status: "registering" } },
        { kind: "deciding", cardOwed: true },
        ENDED,
      ],
      registerDraft: ["lost"],
      parkDraft: [true],
      postDraftCard: ["post_failed"],
      finishDraft: ["lost"],
    }));

    await d.wake();
    await d.waiting(5);
    await d.wake();
    // What finishing left undone is logged; the draft's run still completes.
    await d.run.result();

    expect(d.callsOf()).toEqual([
      ...["readDraft", "registerDraft", "parkDraft"],
      ...["readDraft", "postDraftCard"],
      ...["readDraft", "finishDraft"],
    ]);
    expect(await d.timers()).toEqual([600]);
    await recordHistory(flow, "skill-draft-parked", d.run.workflowId, null);
  });

  it.each(["startDraftTask", "settleDraftTask"] as const)(
    "parks a draft whose %s is out of attempts, and waits when that fails too",
    async (stage) => {
      const d = draft((at) => {
        const view: DraftView = {
          kind: stage === "startDraftTask" ? "unstarted" : "writing",
          at: { ...at, status: "authoring" },
        };
        return {
          readDraft: [view, view, ENDED],
          [stage]: ["lost", "lost"],
          parkDraft: ["lost", true],
          finishDraft: [DONE],
        };
      });
      await d.wake();
      await d.waiting(3);
      await d.wake();
      await d.run.result();
      expect(d.callsOf()).toEqual([
        ...["readDraft", stage, "parkDraft"],
        ...["readDraft", stage, "parkDraft"],
        ...["readDraft", "finishDraft"],
      ]);
      expect(await d.timers()).toEqual([300]);
    },
  );

  it("reads again after a card or a look at the deploy whose result is lost", async () => {
    const d = draft(() => ({
      readDraft: [
        { kind: "awaiting_approval", cardOwed: true },
        { kind: "awaiting_approval", cardOwed: true },
        ENDED,
      ],
      settleDraftDeploy: ["lost", "pending"],
      postDraftCard: ["lost"],
      finishDraft: [DONE],
    }));
    await d.wake();
    await d.waiting(2);
    await d.wake();
    await d.waiting(5);
    await d.wake();
    await d.run.result();
    expect(d.callsOf()).toEqual([
      ...["readDraft", "settleDraftDeploy"],
      ...["readDraft", "settleDraftDeploy", "postDraftCard"],
      ...["readDraft", "finishDraft"],
    ]);
    expect(await d.timers()).toEqual([300, 600]);
  });

  it("reads again at once when the draft moved under its card", async () => {
    const d = draft(() => ({
      readDraft: [{ kind: "deciding", cardOwed: true }, ENDED],
      postDraftCard: ["moved"],
      finishDraft: [DONE],
    }));
    await d.wake();
    await d.run.result();
    expect(d.callsOf()).toEqual(["readDraft", "postDraftCard", "readDraft", "finishDraft"]);
  });

  it("reads again on a wake after a read that kept failing", async () => {
    const d = draft(() => ({ readDraft: ["lost", { kind: "gone" }] }));
    await d.wake();
    await d.waiting(1);
    await d.wake();
    await d.run.result();
    expect(d.callsOf()).toEqual(["readDraft", "readDraft"]);
  });

  it("posts no card twice, and starts again from the row once terminated", async () => {
    const d = draft(() => ({ readDraft: [DECIDING, DECIDING, ENDED], finishDraft: [DONE] }));
    await d.wake();
    await d.waiting(1);
    await d.wake();
    await d.waiting(2);
    await d.run.terminate();
    await d.wake();
    await d.run.result();
    expect(d.callsOf()).toEqual(["readDraft", "readDraft", "readDraft", "finishDraft"]);
  });
});

describe("skillDraftSweepWorkflow", () => {
  it("owes the wakes under the id of its own run", async () => {
    oweDraftWakes.mockResolvedValueOnce(2);

    const run = await runCronOnce(flow, expectDefined(sweep, "sweep"));

    expect(await run.result).toBe(2);
    expect(oweDraftWakes).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(new RegExp(`^cron:${SKILL_DRAFT_SWEEP_ID}`)),
    );
    await recordHistory(flow, "skill-draft-sweep", run.workflowId, null);
  });
});

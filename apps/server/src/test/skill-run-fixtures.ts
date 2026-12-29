import { randomUUID } from "node:crypto";
import type { Transactor } from "../db/index.js";
import { DrizzleSkillStore } from "../skills/store/index.js";
import {
  DrizzleSkillRunMessageStore,
  type SkillRunMessageOutcome,
} from "../skills/store/run-messages.js";

const store = new DrizzleSkillStore();
const runMessages = new DrizzleSkillRunMessageStore();

/** A scheduled run of a skill (one per name) that returned `output`, finished. */
export async function seedReturnedRun(
  tx: Transactor,
  args: { userId: string; profileId: string; output: unknown; name?: string },
): Promise<{ skillId: string; runId: string }> {
  const name = args.name ?? "rates";
  return tx(async (trx) => {
    const skill =
      (await store.getSkillByName(trx, name)) ??
      (await store.insertSkill(trx, {
        name,
        tier: "wasm",
        riskTier: "auto",
        effects: [],
        schedule: null,
        scheduleNextRunAt: null,
        scheduleRunAs: null,
        gitSha: "sha-1",
        lockfileHash: null,
        inputs: { type: "object", properties: {} },
        outputs: null,
      }));
    const { row } = await store.startOrRecoverRun(trx, {
      skillId: skill.id,
      trigger: "cron",
      inputs: {},
      gitSha: "sha-1",
      runAs: { userId: args.userId, profileId: args.profileId },
      idempotencyKey: `skill-cron:${skill.id}:${randomUUID()}`,
    });
    await store.transitionToDispatched(trx, { id: row.id, deadlineAt: new Date(Date.now() + 1e5) });
    await store.transitionToExecuted(trx, {
      id: row.id,
      outcome: { kind: "output", output: args.output },
      resourceUsage: { wallClockMs: 1, peakMemoryBytes: null },
      finishedAt: new Date(),
    });
    await store.transitionToFinished(trx, {
      id: row.id,
      verdict: { status: "success", output: args.output },
    });
    return { skillId: skill.id, runId: row.id };
  });
}

/** A scheduled run's result put in a conversation, its send settled as `outcome`; returns the message's id. */
export async function seedSkillResult(
  tx: Transactor,
  args: {
    userId: string;
    profileId: string;
    conversationId: string;
    text: string;
    /** Null leaves the message being sent. */
    outcome: SkillRunMessageOutcome | null;
    name?: string;
  },
): Promise<string> {
  const { conversationId, text, outcome, ...run } = args;
  const { runId } = await seedReturnedRun(tx, { ...run, output: text });
  return tx(async (trx) => {
    const { id } = await runMessages.insert(trx, runId, {
      status: "sending",
      conversationId,
      text,
    });
    if (outcome !== null) await runMessages.settle(trx, runId, outcome);
    return id;
  });
}

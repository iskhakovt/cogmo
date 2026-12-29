import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { profiles, users } from "../../agent/store/schema.js";
import type { Database, Transactor } from "../../db/index.js";
import { DrizzleOwedEventStore } from "../../temporal/store/index.js";
import { owedEvents as owedEventRows } from "../../temporal/store/schema.js";
import { assertStatus, expectDefined, expectOk } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { frontmatterSchemas } from "../deploy/schemas.js";
import { parseManifest } from "../manifest.js";
import { SkillSourceCache, type SkillSourceCacheEntry } from "../source-cache.js";
import { DrizzleSkillStore } from "../store/index.js";
import { skillRuns } from "../store/schema.js";
import { finishRun } from "./finish-run.js";

const MANIFEST = `---
name: echo
description: echoes its input back
tier: wasm
inputs:
  type: object
  properties: {}
outputs:
  type: object
  required: [echo]
---
`;

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleSkillStore();
const owedEvents = new DrizzleOwedEventStore();
const runInTx: Transactor = (cb) => tx(cb);
const deps = { store, runInTx, owedEvents };
let cached: SkillSourceCacheEntry;

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
  const { manifest } = expectOk(parseManifest(MANIFEST));
  cached = new SkillSourceCache(undefined).put(
    "sha-1",
    { manifest, body: "" },
    expectDefined(frontmatterSchemas(manifest), "the manifest's schemas"),
    null,
  );
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

/** A keyed run row at `recovery_point='executed'` holding `output`. */
async function executedRun(
  output: unknown,
  over: { trigger?: "cron" | "manual"; shadow?: boolean } = {},
): Promise<string> {
  const skill = await tx((trx) =>
    store.insertSkill(trx, {
      name: "echo",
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
    }),
  );
  const [user] = await db.insert(users).values({}).returning({ id: users.id });
  const [profile] = await db
    .insert(profiles)
    .values({ userId: null, name: "default", basePrompt: "", model: "m", toolSet: [] })
    .returning({ id: profiles.id });
  const { row } = await tx((trx) =>
    store.startOrRecoverRun(trx, {
      skillId: skill.id,
      trigger: over.trigger ?? "cron",
      inputs: {},
      gitSha: "sha-1",
      runAs: {
        userId: expectDefined(user, "user").id,
        profileId: expectDefined(profile, "profile").id,
      },
      idempotencyKey: "skill-cron:echo:1",
    }),
  );
  // No store method writes a shadow run.
  if (over.shadow) await db.update(skillRuns).set({ shadow: true });
  await tx((trx) =>
    store.transitionToDispatched(trx, { id: row.id, deadlineAt: new Date(Date.now() + 90_000) }),
  );
  await tx((trx) =>
    store.transitionToExecuted(trx, {
      id: row.id,
      outcome: { kind: "output", output },
      resourceUsage: { wallClockMs: 1, peakMemoryBytes: null },
      finishedAt: new Date(),
    }),
  );
  return row.id;
}

describe("finishRun", () => {
  it("validates the executed output and finishes the row", async () => {
    const runId = await executedRun({ echo: 1 });

    const result = await finishRun(deps, {
      runId,
      skillName: "echo",
      cached,
      executed: { kind: "output", output: { echo: 1 } },
    });

    expect(result).toEqual({ runId, status: "success", output: { echo: 1 } });
    const row = await tx((trx) => store.getRun(trx, runId));
    expect(row?.recoveryPoint).toBe("finished");
    expect(row?.status).toBe("success");
  });

  it("finishes an output failing the outputs schema as output_invalid, keeping the output", async () => {
    const runId = await executedRun({ other: 1 });

    const result = await finishRun(deps, {
      runId,
      skillName: "echo",
      cached,
      executed: { kind: "output", output: { other: 1 } },
    });

    assertStatus(result, "error");
    expect(result).toMatchObject({ errorKind: "output_invalid", output: { other: 1 } });
    expect(result.error).toMatch(/output failed schema validation for skill 'echo'/);
    const row = await tx((trx) => store.getRun(trx, runId));
    expect(row).toMatchObject({
      status: "error",
      errorKind: "output_invalid",
      output: { other: 1 },
    });
  });

  it("finishes an executed error with the kind the worker reported", async () => {
    const runId = await executedRun({ echo: 1 });
    // The row's own payload is the worker's; the verdict follows `executed`.
    const result = await finishRun(deps, {
      runId,
      skillName: "echo",
      cached,
      executed: { kind: "error", error: { kind: "wall_clock_exceeded", message: "slow" } },
    });

    expect(result).toEqual({
      runId,
      status: "error",
      errorKind: "wall_clock_exceeded",
      error: "slow",
    });
  });

  it("returns the settled result when another attempt finished the row first", async () => {
    const runId = await executedRun({ echo: 1 });
    const args = {
      runId,
      skillName: "echo",
      cached,
      executed: { kind: "output", output: { echo: 1 } },
    } as const;
    await finishRun(deps, args);

    const second = await finishRun(deps, args);

    expect(second).toEqual({ runId, status: "success", output: { echo: 1 } });
  });
});

describe("finishRun owing the user a message", () => {
  const NO_OUTPUTS = MANIFEST.replace(/outputs:[\s\S]*?---\n$/, "---\n");

  /** The cached skill that declares no `outputs`, so any output passes. */
  function anyOutput(): SkillSourceCacheEntry {
    const { manifest } = expectOk(parseManifest(NO_OUTPUTS));
    return new SkillSourceCache(undefined).put(
      "sha-1",
      { manifest, body: "" },
      expectDefined(frontmatterSchemas(manifest), "the manifest's schemas"),
      null,
    );
  }

  const owed = async () => (await db.select().from(owedEventRows)).map((row) => row.event);

  async function finish(output: unknown, over: Parameters<typeof executedRun>[1] = {}) {
    const runId = await executedRun(output, over);
    const args = {
      runId,
      skillName: "echo",
      cached: anyOutput(),
      executed: { kind: "output", output },
    } as const;
    await finishRun(deps, args);
    return args;
  }

  it("owes one message for a scheduled run's result, by ids alone, however often it finishes", async () => {
    const args = await finish("EUR 1.17");
    await finishRun(deps, args);

    const events = await owed();
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      name: "skills/run.returned",
      data: { runId: args.runId },
    });
    expect(JSON.stringify(events)).not.toContain("EUR");
    expect(JSON.stringify(events)).not.toContain("echo");
  });

  it.each([[null], [""], ["  \n"], [[]], [{}]])("owes nothing for %j", async (output) => {
    await finish(output);
    expect(await owed()).toEqual([]);
  });

  it("owes nothing for a run someone waits for", async () => {
    await finish("EUR 1.17", { trigger: "manual" });
    expect(await owed()).toEqual([]);
  });

  it("owes nothing for a shadow run", async () => {
    await finish("EUR 1.17", { shadow: true });
    expect(await owed()).toEqual([]);
  });

  it("owes nothing for an output its schema refuses, or an error", async () => {
    const refused = await executedRun({ other: 1 });
    await finishRun(deps, {
      runId: refused,
      skillName: "echo",
      cached,
      executed: { kind: "output", output: { other: 1 } },
    });
    expect(await owed()).toEqual([]);
  });
});

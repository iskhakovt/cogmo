import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { profiles, users } from "../../agent/store/schema.js";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import {
  DrizzleSkillEgressStore,
  type EgressEnd,
  type EgressRequestRow,
  type SkillEgressClass,
} from "./egress.js";
import { egressCaGenerations, skillEgress, skillRuns, skills } from "./schema.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
let skillId: string;
let runId: string;
let runAs: { runAsUserId: string; runAsProfileId: string };
const store = new DrizzleSkillEgressStore();
const SHA = "0123456789abcdef0123456789abcdef01234567";

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

beforeEach(async () => {
  const [user] = await db.insert(users).values({}).returning({ id: users.id });
  const [profile] = await db
    .insert(profiles)
    .values({ userId: null, name: "default", basePrompt: "", model: "m", toolSet: [] })
    .returning({ id: profiles.id });
  runAs = {
    runAsUserId: expectDefined(user, "user").id,
    runAsProfileId: expectDefined(profile, "profile").id,
  };
  const [skill] = await db
    .insert(skills)
    .values({
      name: "weather",
      tier: "wasm",
      riskTier: "notify",
      effects: [],
      gitSha: SHA,
      inputs: { type: "object" },
    })
    .returning({ id: skills.id });
  skillId = expectDefined(skill, "skill").id;
  runId = await insertRun({ deadline: "1 minute" });
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

async function insertRun(run: {
  deadline: string | null;
  /** False for a row from before runs recorded their sha. */
  audited?: boolean;
  shadow?: boolean;
}): Promise<string> {
  const [row] = await db
    .insert(skillRuns)
    .values({
      skillId,
      trigger: "cron",
      status: "running",
      inputs: {},
      ...(run.audited !== false && { gitSha: SHA, ...runAs }),
      shadow: run.shadow ?? false,
      recoveryPoint: run.deadline === null ? "started" : "dispatched",
      deadlineAt: run.deadline === null ? null : sql`now() + ${run.deadline}::interval`,
    })
    .returning({ id: skillRuns.id });
  return expectDefined(row, "run").id;
}

const request = (): EgressRequestRow => ({
  runId,
  credentialClass: "run",
  method: "GET",
  origin: "https://api.test",
  path: "/a",
  requestBytes: 3,
});
const begin = () => tx((trx) => store.beginEgress(trx, request()));
const complete = (id: string, end: EgressEnd) => tx((trx) => store.completeEgress(trx, id, end));
const rows = () => db.select().from(skillEgress).orderBy(skillEgress.id);

/** What `query` rejected with; a query that succeeds fails the test. */
function rejected(query: PromiseLike<unknown>): Promise<unknown> {
  return Promise.resolve(query).then(
    () => expect.fail("the database accepted it"),
    (e: unknown) => e,
  );
}

describe("getEgressRun", () => {
  const readAs = (subject: { class: SkillEgressClass; runId: string }) =>
    tx((trx) => store.getEgressRun(trx, subject));
  const read = (id: string) => readAs({ class: "run", runId: id });
  const readPopulate = (id: string) => readAs({ class: "populate", runId: id });

  it("reads a dispatched run's skill, sha and shadow flag", async () => {
    const shadow = await insertRun({ deadline: "1 minute", shadow: true });

    expect(await read(runId)).toEqual({
      kind: "admitted",
      skillName: "weather",
      gitSha: SHA,
      shadow: false,
    });
    expect(await read(shadow)).toMatchObject({ kind: "admitted", shadow: true });
  });

  it.each([
    ["not yet dispatched", { deadline: null }],
    ["past its deadline", { deadline: "-1 second" }],
    ["without a sha", { deadline: "1 minute", audited: false }],
  ])("reads a run %s as not admitted", async (_name, run) => {
    expect(await read(await insertRun(run))).toEqual({ kind: "not_admitted" });
  });

  it("reads a run that ended as not admitted", async () => {
    await db
      .update(skillRuns)
      .set({
        recoveryPoint: "executed",
        output: {},
        resourceUsage: { wallClockMs: 1, peakMemoryBytes: null },
        finishedAt: new Date(),
      })
      .where(eq(skillRuns.id, runId));

    expect(await read(runId)).toEqual({ kind: "not_admitted" });
  });

  it("admits a populate only before its run is dispatched", async () => {
    const started = await insertRun({ deadline: null });

    expect(await readPopulate(started)).toMatchObject({ kind: "admitted", gitSha: SHA });
    expect(await readPopulate(runId)).toEqual({ kind: "not_admitted" });
    expect(await read(started)).toEqual({ kind: "not_admitted" });
  });

  it.each([
    ["14 minutes 50 seconds", "admitted"],
    ["15 minutes 10 seconds", "not_admitted"],
  ])("reads a populate whose run started %s ago as %s", async (age, kind) => {
    const started = await insertRun({ deadline: null });
    await db
      .update(skillRuns)
      .set({ createdAt: sql`now() - ${age}::interval` })
      .where(eq(skillRuns.id, started));

    expect(await readPopulate(started)).toMatchObject({ kind });
  });

  it("knows no run by an id without one", async () => {
    expect(await read(skillId)).toEqual({ kind: "missing" });
  });
});

describe("skill_egress", () => {
  it("completes a pending row once", async () => {
    const id = await begin();
    expect(await rows()).toMatchObject([{ outcome: "pending", status: null, responseBytes: null }]);

    expect(await complete(id, { outcome: "forwarded", status: 200, responseBytes: 9 })).toBe(true);
    const failed = {
      outcome: "failed",
      failureReason: "timeout",
      status: null,
      responseBytes: 0,
    } as const;
    expect(await complete(id, failed)).toBe(false);
    expect(await rows()).toMatchObject([
      { outcome: "forwarded", status: 200, responseBytes: 9, failureReason: null, requestBytes: 3 },
    ]);
  });

  it("sweeps what is pending and leaves the rest", async () => {
    const done = await begin();
    await complete(done, { outcome: "forwarded", status: 200, responseBytes: 9 });
    await begin();

    expect(await tx((trx) => store.failLostEgress(trx))).toBe(1);
    expect(await rows()).toMatchObject([
      { outcome: "forwarded" },
      { outcome: "failed", failureReason: "process_lost", status: null, responseBytes: null },
    ]);
  });

  it("inserts a refused request at its outcome", async () => {
    await tx((trx) =>
      store.insertEndedEgress(trx, request(), {
        outcome: "denied",
        failureReason: "host_not_allowed",
        status: null,
        responseBytes: 0,
      }),
    );

    expect(await rows()).toMatchObject([{ outcome: "denied", failureReason: "host_not_allowed" }]);
  });

  it.each([
    ["a denial without its reason", "chk_skill_egress_failure_reason", { outcome: "denied" }],
    [
      "a reason on a forwarded request",
      "chk_skill_egress_failure_reason",
      { outcome: "forwarded", status: 200, responseBytes: 1, failureReason: "timeout" },
    ],
    [
      "a forwarded request without a status",
      "chk_skill_egress_response",
      { outcome: "forwarded", responseBytes: 1 },
    ],
    [
      "a pending request with a status",
      "chk_skill_egress_response",
      { outcome: "pending", status: 200 },
    ],
  ] as const)("refuses %s", async (_name, constraint, end) => {
    expectPgError(
      await rejected(db.insert(skillEgress).values({ ...request(), ...end })),
      "23514",
      constraint,
    );
  });
});

describe("egress_ca_generations", () => {
  const insert = () => tx((trx) => store.insertCa(trx, (generation) => `ca/${generation}`));
  const statuses = async () =>
    (await db.select().from(egressCaGenerations).orderBy(egressCaGenerations.generation)).map(
      ({ generation, status }) => `${generation} ${status}`,
    );

  it("numbers generations and keeps one active and one retiring", async () => {
    expect(await tx((trx) => store.getActiveCa(trx))).toBeNull();
    expect(await insert()).toEqual({ kind: "inserted", generation: 1, secretName: "ca/1" });
    expect(await insert()).toEqual({ kind: "inserted", generation: 2, secretName: "ca/2" });
    expect(await statuses()).toEqual(["1 retiring", "2 active"]);
    expect(await insert()).toEqual({ kind: "retiring_exists" });

    await tx((trx) => store.retireCa(trx));
    expect(await insert()).toEqual({ kind: "inserted", generation: 3, secretName: "ca/3" });
    expect(await statuses()).toEqual(["1 retired", "2 retiring", "3 active"]);
    expect(await tx((trx) => store.getActiveCa(trx))).toEqual({
      generation: 3,
      secretName: "ca/3",
    });
    expect(await tx((trx) => store.listTrustedCas(trx))).toEqual([
      { generation: 2, secretName: "ca/2", status: "retiring" },
      { generation: 3, secretName: "ca/3", status: "active" },
    ]);
  });

  it("refuses a second active generation", async () => {
    await insert();

    expectPgError(
      await rejected(
        db
          .insert(egressCaGenerations)
          .values({ generation: 9, status: "active", secretName: "other" }),
      ),
      "23505",
      "uq_egress_ca_generations_active",
    );
  });
});

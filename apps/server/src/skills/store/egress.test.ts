import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { profiles, users } from "../../agent/store/schema.js";
import type { Database, Transactor } from "../../db/index.js";
import { expectDefined, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { DrizzleSkillEgressStore, type EgressEnd, type EgressRequestRow } from "./egress.js";
import {
  egressCaGenerations,
  skillEgress,
  skillRegisterSessions,
  skillRuns,
  skills,
} from "./schema.js";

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
  bindings: null,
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
  const readAs = (subject: { class: "run" | "populate"; runId: string }) =>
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

describe("skill_register_sessions", () => {
  const insert = () =>
    tx((trx) => store.insertRegisterSession(trx, { skillName: "weather", tipSha: SHA }));
  const startCode = (id: string) => tx((trx) => store.startRegisterCode(trx, id));
  const end = (id: string) => tx((trx) => store.endRegisterSession(trx, id));
  const read = (id: string, phase: "register_install" | "register_code") =>
    tx((trx) => store.getEgressRegisterSession(trx, { phase, registerSessionId: id }));
  const admitted = { kind: "admitted", skillName: "weather", tipSha: SHA };
  const refused = { kind: "not_admitted" };
  /** How many minutes from now the row expires. */
  const minutesLeft = async (id: string) => {
    const [row] = await db
      .select({
        minutes: sql<number>`round(extract(epoch from expires_at - now()) / 60)::int`,
      })
      .from(skillRegisterSessions)
      .where(eq(skillRegisterSessions.id, id));
    return expectDefined(row, "session").minutes;
  };

  it("admits each phase alone, and neither once done", async () => {
    const id = await insert();
    expect(await read(id, "register_install")).toEqual(admitted);
    expect(await read(id, "register_code")).toEqual(refused);

    expect(await startCode(id)).toBe(true);
    expect(await read(id, "register_install")).toEqual(refused);
    expect(await read(id, "register_code")).toEqual(admitted);

    expect(await end(id)).toBe(true);
    expect(await read(id, "register_install")).toEqual(refused);
    expect(await read(id, "register_code")).toEqual(refused);
  });

  it("makes each transition once, and none out of its order", async () => {
    const id = await insert();
    expect(await startCode(id)).toBe(true);
    expect(await startCode(id)).toBe(false);
    expect(await end(id)).toBe(true);
    expect(await end(id)).toBe(false);
    expect(await startCode(id)).toBe(false);

    const compiledOnly = await insert();
    expect(await end(compiledOnly)).toBe(true);
    expect(await startCode(skillId)).toBe(false);
    expect(await end(skillId)).toBe(false);
  });

  it("gives each phase a bound of its own, past which it is refused", async () => {
    const id = await insert();
    expect(await minutesLeft(id)).toBe(12);
    await startCode(id);
    expect(await minutesLeft(id)).toBe(15);

    await db.update(skillRegisterSessions).set({ expiresAt: sql`now() - interval '1 second'` });
    expect(await read(id, "register_code")).toEqual(refused);
  });

  it("moves no other row, and knows none by an id without one", async () => {
    const id = await insert();
    const other = await insert();
    await end(other);
    expect(await read(id, "register_install")).toEqual(admitted);
    expect(await read(skillId, "register_install")).toEqual({ kind: "missing" });
  });
});

describe("skill_egress", () => {
  it("records a register's request under its session", async () => {
    const registerSessionId = await tx((trx) =>
      store.insertRegisterSession(trx, { skillName: "weather", tipSha: SHA }),
    );
    const { method, origin, path, requestBytes, bindings } = request();
    await tx((trx) =>
      store.beginEgress(trx, {
        credentialClass: "verify_install",
        registerSessionId,
        method,
        origin,
        path,
        requestBytes,
        bindings,
      }),
    );

    expect(await rows()).toMatchObject([
      { credentialClass: "verify_install", runId: null, registerSessionId },
    ]);
  });

  it("refuses a request of no subject, of two, or of the other kind's class", async () => {
    const registerSessionId = await tx((trx) =>
      store.insertRegisterSession(trx, { skillName: "weather", tipSha: SHA }),
    );
    const pending = { ...request(), outcome: "pending" } as const;
    const insert = (row: Partial<typeof skillEgress.$inferInsert>) =>
      rejected(db.insert(skillEgress).values({ ...pending, ...row }));

    const none = { credentialClass: "verify_code", runId: null } as const;
    expectPgError(await insert(none), "23514", "chk_skill_egress_subject");
    expectPgError(await insert({ registerSessionId }), "23514", "chk_skill_egress_subject");
    const mixed = "chk_skill_egress_class_subject";
    expectPgError(await insert({ credentialClass: "verify_code" }), "23514", mixed);
    expectPgError(await insert({ runId: null, registerSessionId }), "23514", mixed);
  });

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

  describe("deleteExpiredEgress", () => {
    /** An ended request, or a pending one, whose row is `age` old. */
    async function aged(age: string, end: EgressEnd | null): Promise<string> {
      const id = await begin();
      if (end !== null) await complete(id, end);
      await db
        .update(skillEgress)
        .set({ createdAt: sql`now() - ${age}::interval` })
        .where(eq(skillEgress.id, id));
      return id;
    }
    const forwarded: EgressEnd = { outcome: "forwarded", status: 200, responseBytes: 9 };
    const lost: EgressEnd = {
      outcome: "failed",
      failureReason: "process_lost",
      status: null,
      responseBytes: 0,
    };
    const purge = (limit: number) =>
      tx((trx) => store.deleteExpiredEgress(trx, { olderThanDays: 30, limit }));
    const ids = async () => (await rows()).map((row) => row.id);

    it("deletes ended rows past the age, and keeps younger and pending ones", async () => {
      await aged("30 days 1 minute", forwarded);
      await aged("31 days", lost);
      const young = await aged("29 days 23 hours", forwarded);
      const pending = await aged("90 days", null);

      expect(await purge(10)).toBe(2);
      expect(await ids()).toEqual([young, pending]);
    });

    it("takes the oldest up to its limit, past a pending row in front", async () => {
      const pending = await aged("90 days", null);
      await aged("60 days", forwarded);
      await aged("50 days", forwarded);
      const last = await aged("40 days", forwarded);

      expect(await purge(2)).toBe(2);
      expect(await ids()).toEqual([pending, last]);
      expect(await purge(2)).toBe(1);
      expect(await purge(2)).toBe(0);
    });

    it("leaves the run a deleted row named", async () => {
      await aged("31 days", forwarded);

      await purge(10);

      expect(await db.select().from(skillRuns).where(eq(skillRuns.id, runId))).toHaveLength(1);
    });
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

describe("skill_egress.bindings", () => {
  it("is refused malformed, on the way in and on the way out", async () => {
    const bindings = [{ name: "key", use: "leaked" }] as unknown as EgressRequestRow["bindings"];
    await expect(tx((trx) => store.beginEgress(trx, { ...request(), bindings }))).rejects.toThrow();

    await tx((trx) =>
      store.insertEndedEgress(
        trx,
        { ...request(), runId, credentialClass: "run" },
        {
          outcome: "denied",
          failureReason: "credential_unavailable",
          status: null,
          responseBytes: 0,
        },
      ),
    );
    await tx((trx) =>
      trx.execute(sql`UPDATE skill_egress SET bindings = '[{"name": "key", "use": "leaked"}]'`),
    );
    await expect(tx((trx) => store.listUnavailableSecrets(trx, runId))).rejects.toThrow();
  });
});

describe("listUnavailableSecrets", () => {
  it("names each secret the run's requests were refused for, once", async () => {
    const refuse = (
      bindings: EgressRequestRow["bindings"],
      failureReason: "credential_unavailable" | "host_not_allowed",
      of = runId,
    ) =>
      tx((trx) =>
        store.insertEndedEgress(
          trx,
          { ...request(), runId: of, credentialClass: "run", bindings },
          { outcome: "denied", failureReason, status: null, responseBytes: 0 },
        ),
      );
    const other = await insertRun({ deadline: "1 minute" });
    await refuse([{ name: "b", use: "unavailable" }], "credential_unavailable");
    await refuse(
      [
        { name: "a", use: "unavailable" },
        { name: "b", use: "unavailable" },
        { name: "strayed", use: "misuse" },
      ],
      "credential_unavailable",
    );
    await refuse([{ name: "elsewhere", use: "misuse" }], "host_not_allowed");
    await refuse([{ name: "other", use: "unavailable" }], "credential_unavailable", other);

    expect(await tx((trx) => store.listUnavailableSecrets(trx, runId))).toEqual(["a", "b"]);
  });
});

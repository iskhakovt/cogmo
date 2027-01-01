/// <reference path="../../test/vitest.d.ts" />

import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { asc, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { profiles } from "../agent/store/schema.js";
import { bootstrapLock } from "../db/bootstrap-lock.js";
import { db, transactor } from "../db/index.js";
import { DrizzleMcpStore } from "../mcp/store/index.js";
import { DrizzleSecretsStore } from "../secrets/store/index.js";
import { DrizzleServeStore } from "../serve/store/index.js";
import type { EgressListener } from "../skills/egress/listener.js";
import { EGRESS_PROXY_LOCK_KEY } from "../skills/egress/proxy-lock.js";
import { DrizzleSkillEgressStore } from "../skills/store/egress.js";
import { DrizzleSkillStore } from "../skills/store/index.js";
import { skillEgress, skillRuns, skills } from "../skills/store/schema.js";
import { expectDefined } from "../test/assertions.js";
import { fileDefaultUserId } from "../test/integration-file.js";
import { skillsRepoAt } from "../test/skills-repo.js";
import { createSkillEgress, type SkillEgress } from "./egress.js";

/** Named before the imports above build the pool, as `cogmo serve` does. */
await vi.hoisted(async () => {
  const { nameConnections, SERVE_CONNECTIONS } = await import("../db/connection-name.js");
  nameConnections(SERVE_CONNECTIONS);
});

/**
 * The proxy as a deployment runs it: the listener under its lock in the
 * file's Postgres, admitting a run by its row and the allowlist committed at
 * its sha. The upstream's name never resolves, so nothing leaves the machine.
 */

const git = promisify(execFile);

const MANIFEST = `---
name: weather
description: reaches one host that never resolves
tier: wasm
network:
  allow:
    - upstream.invalid
inputs:
  type: object
  properties: {}
---
`;

const runInTx = transactor(db);
const serveStore = new DrizzleServeStore();
let repoPath: string;
let egress: SkillEgress;
let listener: EgressListener;
let runId: string;

async function commit(message: string): Promise<string> {
  const as = ["-c", "user.name=test", "-c", "user.email=test@cogmo.dev"];
  await git("git", ["-C", repoPath, "add", "-A"]);
  await git("git", ["-C", repoPath, ...as, "commit", "-q", "--allow-empty", "-m", message]);
  return (await git("git", ["-C", repoPath, "rev-parse", "HEAD"])).stdout.trim();
}

beforeAll(async () => {
  repoPath = await mkdtemp(join(tmpdir(), "egress-skills-"));
  await git("git", ["init", "-q", "-b", "main", repoPath]);
  const layout = await commit("layout");
  await mkdir(join(repoPath, "skills/weather"), { recursive: true });
  await writeFile(join(repoPath, "skills/weather/SKILL.md"), MANIFEST);
  await writeFile(join(repoPath, "skills/weather/skill.py"), "async def run(i, ctx): return {}\n");
  const gitSha = await commit("weather");

  const [profile] = await db.select({ id: profiles.id }).from(profiles).limit(1);
  const [skill] = await db
    .insert(skills)
    .values({
      name: "weather",
      tier: "wasm",
      riskTier: "notify",
      effects: [],
      gitSha,
      inputs: { type: "object" },
    })
    .returning({ id: skills.id });
  const [run] = await db
    .insert(skillRuns)
    .values({
      skillId: expectDefined(skill, "skill").id,
      trigger: "cron",
      status: "running",
      inputs: {},
      gitSha,
      runAsUserId: fileDefaultUserId(),
      runAsProfileId: expectDefined(profile, "profile").id,
      shadow: false,
      recoveryPoint: "dispatched",
      deadlineAt: sql`now() + interval '5 minutes'`,
    })
    .returning({ id: skillRuns.id });
  runId = expectDefined(run, "run").id;

  egress = expectDefined(
    await createSkillEgress(
      {
        bootstrapLock: bootstrapLock(db.$client),
        mcpStore: new DrizzleMcpStore(),
        runInTx,
        secretsStore: new DrizzleSecretsStore(new Uint8Array(32)),
        serveStore,
        skillEgressKey: new Uint8Array(32).fill(1),
        skillEgressStore: new DrizzleSkillEgressStore(),
        skillStore: new DrizzleSkillStore(),
      },
      skillsRepoAt(repoPath, layout),
      join(repoPath, ".egress"),
      join(repoPath, ".sockets"),
    ),
    "egress",
  );
});

afterAll(async () => {
  await listener?.stop();
  await rm(repoPath, { recursive: true, force: true });
});

/** The names `cogmo temporal rebuild` would find the lock's connection by. */
const lockHolders = async () => [
  ...(await db.execute(sql`
    SELECT a.application_name FROM pg_locks l JOIN pg_stat_activity a USING (pid)
    WHERE l.locktype = 'advisory' AND l.granted AND a.datname = current_database()
      AND (l.classid::bigint << 32 | l.objid::bigint) = ${EGRESS_PROXY_LOCK_KEY}`)),
];

const live = () => runInTx((tx) => serveStore.getLiveListener(tx));

describe("the skills egress proxy in a deployment", () => {
  it("fails a run's requests closed until it listens, admits by the run's row, and closes with the process", async () => {
    const session = egress.run.open(runId);
    const get = async (url: string) => {
      const { result } = await session.http.send({
        method: "GET",
        url: new URL(url),
        headers: {},
        body: null,
        timeoutMs: 10_000,
      });
      return result._unsafeUnwrapErr();
    };
    session.secretIssued("tok en");
    expect((await get("https://upstream.invalid/")).message).toContain("proxy is not answering");
    expect(await egress.run.healthy()).toBe(false);
    expect(await live()).toBeNull();

    listener = egress.listen(await runInTx((tx) => serveStore.insertInstance(tx)));
    await expect.poll(() => listener.state(), { timeout: 20_000 }).toEqual({ kind: "listening" });
    expect(await egress.run.healthy()).toBe(true);
    expect(await lockHolders()).toEqual([{ application_name: "cogmo serve" }]);
    expect(await live()).not.toBeNull();

    expect(await get("https://upstream.invalid/bot/tok%20en?q=1")).toMatchObject({
      kind: "network_error",
      message: expect.stringContaining("could not be reached"),
    });
    expect((await get("https://other.invalid/")).kind).toBe("blocked_destination");
    await db
      .update(skillRuns)
      .set({ deadlineAt: sql`now() - interval '1 second'` })
      .where(eq(skillRuns.id, runId));
    expect((await get("https://upstream.invalid/late")).message).toContain("no longer in flight");

    await expect
      .poll(() =>
        db
          .select({
            origin: skillEgress.origin,
            path: skillEgress.path,
            outcome: skillEgress.outcome,
            reason: skillEgress.failureReason,
          })
          .from(skillEgress)
          .where(eq(skillEgress.runId, runId))
          .orderBy(asc(skillEgress.id)),
      )
      .toEqual([
        {
          origin: "https://upstream.invalid",
          path: "/bot/{{raw}}",
          outcome: "failed",
          reason: "upstream_error",
        },
        {
          origin: "https://other.invalid",
          path: "/",
          outcome: "denied",
          reason: "host_not_allowed",
        },
        {
          origin: "https://upstream.invalid",
          path: "/late",
          outcome: "denied",
          reason: "credential_revoked",
        },
      ]);

    session.close();
    await listener.stop();
    expect(await live()).toBeNull();
    expect(await egress.run.healthy()).toBe(false);
  }, 60_000);
});

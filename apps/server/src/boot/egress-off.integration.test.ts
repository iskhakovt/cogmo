/// <reference path="../../test/vitest.d.ts" />

import { eq, sql } from "drizzle-orm";
import { ok } from "neverthrow";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { db } from "../db/index.js";
import { env } from "../env.js";
import { bootstrap } from "../index.js";
import { AnthropicProvider } from "../llm/anthropic.js";
import { cogmoInstances } from "../sandbox/store/schema.js";
import { serveHeartbeats, serveInstances } from "../serve/store/schema.js";
import { EGRESS_PROXY_LOCK_KEY } from "../skills/egress/proxy-lock.js";
import { skillContextCalls, skillEgress, skills } from "../skills/store/schema.js";
import { assertStatus } from "../test/assertions.js";
import { mockFilesService } from "../test/factories.js";
import { fileLlmockUrl } from "../test/integration-file.js";

/**
 * A deployment that never set `COGMO_SKILLS_EGRESS_DIR`: `cogmo serve`'s boot
 * leaves the proxy's lock, heartbeat and liveness entry alone, and `ctx.http`
 * goes out from the host.
 */

const MANIFEST = `---
name: egress_off
description: reads one page through ctx.http
tier: wasm
network:
  allow:
    - api.example.com
inputs:
  type: object
  properties: {}
---
`;
const BODY = `
async def run(inputs, ctx):
    return await ctx.http.get("https://api.example.com/v1")
`;

const fetchFromHost = vi.fn(async () => new Response("direct"));
let booted: Awaited<ReturnType<typeof bootstrap>>;

beforeAll(async () => {
  booted = await bootstrap({
    providerOverride: new AnthropicProvider("test-key", fileLlmockUrl()),
    skillCtxHttpOverride: {
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      fetch: fetchFromHost,
    },
  });
});

afterAll(async () => {
  await booted?.egressListener?.stop();
  await booted?.orchestration.temporal.close();
});

describe("a boot without COGMO_SKILLS_EGRESS_DIR", () => {
  it("runs no listener, holds no lock, writes no row but the process's own and adds no liveness entry", async () => {
    expect(env.COGMO_SKILLS_EGRESS_DIR).toBeUndefined();
    expect(booted.egressListener).toBeNull();

    const held = await db.execute(sql`
      SELECT pid FROM pg_locks
      WHERE locktype = 'advisory'
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND ((classid::bigint << 32) | objid::bigint) = ${EGRESS_PROXY_LOCK_KEY}`);
    expect([...held]).toEqual([]);
    expect(await db.select({ id: serveInstances.id }).from(serveInstances)).toEqual([
      { id: booted.serveInstanceId },
    ]);
    const sandboxes = await db.select().from(cogmoInstances);
    expect(sandboxes.map((row) => row.id)).toEqual(
      booted.sandboxInstanceId === null ? [] : [booted.sandboxInstanceId],
    );
    expect(sandboxes.every((row) => row.serveInstanceId === booted.serveInstanceId)).toBe(true);
    expect(await db.select().from(serveHeartbeats)).toEqual([]);
    expect(booted.liveness.results().map(({ check }) => check)).not.toContain("skills:egress");
  });

  it("sends ctx.http from the host, audited as a context call", async () => {
    const { skillRunner, user, profile } = booted;
    await skillRunner.__registerForTests({
      name: "egress_off",
      manifestSource: MANIFEST,
      body: BODY,
    });
    const ran = (
      await skillRunner.invoke({
        name: "egress_off",
        inputs: {},
        runAs: {
          userId: user.id,
          profileId: profile.id,
          service: {
            memory: { recall: vi.fn(), stageRetain: vi.fn().mockResolvedValue(ok(undefined)) },
            files: mockFilesService(),
          },
        },
      })
    )._unsafeUnwrap();
    assertStatus(ran, "success");

    expect(ran.output).toMatchObject({ status: 200, body: "direct" });
    expect(fetchFromHost).toHaveBeenCalledTimes(1);
    expect(
      await db
        .select({ target: skillContextCalls.target, ok: skillContextCalls.ok })
        .from(skillContextCalls)
        .where(eq(skillContextCalls.runId, ran.runId)),
    ).toEqual([{ target: "https://api.example.com", ok: true }]);
    expect(await db.select().from(skillEgress)).toEqual([]);
    expect(await db.select({ name: skills.name }).from(skills)).toEqual([{ name: "egress_off" }]);
  });
});

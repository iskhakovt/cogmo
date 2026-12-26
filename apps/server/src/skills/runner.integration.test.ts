/// <reference path="../../test/vitest.d.ts" />

/**
 * Skill runner against the integration stack — real Postgres (postgres-js),
 * real DrizzleSecretsStore with AES-GCM round-trips, real Pyodide worker, and
 * a run-as identity built by `resolveSkillRunAs` over the real agent store.
 * The unit `runner.test.ts` uses PGlite + mocked services; this tier verifies:
 *   • JSONB columns survive postgres-js (catches PGlite-vs-real divergence).
 *   • ctx.memory.remember stages into `pending_memories` under the run's user.
 *   • ctx.secrets.get decrypts a real AES-GCM-encrypted secret.
 *   • Concurrent invocations don't corrupt rows or cross-leak handlers.
 */

import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { DrizzleAgentStore } from "../agent/store/index.js";
import { pendingMemories } from "../agent/store/schema.js";
import { transactor } from "../db/index.js";
import * as schema from "../db/schemas.js";
import { HindsightMemoryProvider } from "../memory/hindsight.js";
import { deriveMasterKey, generateMasterKey, parseMasterKey } from "../secrets/encryption.js";
import { DrizzleSecretsStore } from "../secrets/store/index.js";
import { assertStatus, expectOk } from "../test/assertions.js";
import { mockFileWorkspace, mockMcpStore } from "../test/factories.js";
import { fileDatabaseUrl } from "../test/integration-file.js";
import { deployDrafts } from "../test/skill-drafts.js";
import { offlineWasm } from "../test/skills-fixtures.js";
import { resolveSkillRunAs, type SkillRunAs } from "./run-as.js";
import { SkillRunnerImpl } from "./runner.js";
import { DrizzleSkillStore } from "./store/index.js";

const SUITE = randomBytes(4).toString("hex");
const skillName = (tag: string) => `it-${SUITE}-${tag}`;

let sql: ReturnType<typeof postgres>;
let db: ReturnType<typeof drizzle<typeof schema>>;
let store: DrizzleSkillStore;
let secretsStore: DrizzleSecretsStore;
let tx: ReturnType<typeof transactor>;
/** A user and profile of this file's own, which every invocation runs as. */
let runAs: SkillRunAs;
let wasmRoot: string;

beforeAll(async () => {
  wasmRoot = await mkdtemp(join(tmpdir(), "runner-it-wasm-"));
  sql = postgres(fileDatabaseUrl(), { max: 4 });
  db = drizzle(sql, { schema });
  tx = transactor(db);
  store = new DrizzleSkillStore();

  const key = deriveMasterKey(parseMasterKey(generateMasterKey()), "cogmo/secrets-at-rest/v1");
  secretsStore = new DrizzleSecretsStore(key);

  const agentStore = new DrizzleAgentStore();
  const identity = await tx(async (trx) => {
    const user = await agentStore.createUser(trx);
    const profile = await agentStore
      .createProfile(trx, {
        userId: user.id,
        name: `runner-it-${SUITE}`,
        basePrompt: "",
        model: "m",
        toolSet: [],
      })
      .then(expectOk);
    return { userId: user.id, profileId: profile.id };
  });
  runAs = await resolveSkillRunAs(
    {
      runInTx: tx,
      agentStore,
      memory: new HindsightMemoryProvider(inject("hindsightUrl"), {
        apiKey: inject("hindsightApiKey"),
      }),
      fileWorkspace: mockFileWorkspace(),
    },
    identity,
  );
}, 60_000);

afterAll(async () => {
  await sql.end();
  await rm(wasmRoot, { recursive: true, force: true });
});

async function makeRunner() {
  return SkillRunnerImpl.create({
    releaseVersion: "dev",
    store,
    runInTx: tx,
    drafts: deployDrafts(),
    secretsStore,
    mcpStore: mockMcpStore(),
    userTimezone: "UTC",
    // No skill here is scheduled, so the identity never reaches a row.
    defaultRunAs: { userId: "it-owner", profileId: "it-profile" },
    // No skill here declares dependencies, so the resolver is never asked.
    ...offlineWasm(wasmRoot),
  });
}

const ECHO_BODY = `
async def run(inputs, ctx):
    return {"echo": inputs["x"] + 1}
`;

const echoManifest = (name: string) => `---
name: ${name}
description: integration-tier echo skill
tier: wasm
inputs:
  type: object
  properties:
    x:
      type: integer
  required:
    - x
---
`;

describe("SkillRunnerImpl (integration)", { timeout: 60_000 }, () => {
  it("invokes a wasm skill end-to-end against real Postgres + Pyodide", async () => {
    const runner = await makeRunner();
    const name = skillName("echo");
    await runner.__registerForTests({
      name,
      manifestSource: echoManifest(name),
      body: ECHO_BODY,
    });
    const result = (await runner.invoke({ name, inputs: { x: 7 }, runAs }))._unsafeUnwrap();
    assertStatus(result, "success");
    expect(result.output).toEqual({ echo: 8 });

    const run = await tx((trx) => store.getRun(trx, result.runId));
    expect(run?.status).toBe("success");
    expect(run?.output).toEqual({ echo: 8 });
    expect(run?.finishedAt).toBeInstanceOf(Date);
  });

  it("ctx.secrets.get reads a real AES-GCM-encrypted secret from Postgres", async () => {
    const secretName = skillName("api_key").replace(/-/g, "_");
    await tx((trx) =>
      secretsStore.putSecret(trx, {
        name: secretName,
        plaintext: "sk-real-secret-value",
        description: "test secret",
      }),
    );

    const name = skillName("uses-secret");
    const manifest = `---
name: ${name}
description: a skill that fetches a real secret
tier: wasm
inputs:
  type: object
  properties: {}
secrets:
  - ${secretName}
---
`;
    const body = `
async def run(inputs, ctx):
    v = await ctx.secrets.get("${secretName}")
    return {"len": len(v), "starts_with": v[:5]}
`;
    const runner = await makeRunner();
    await runner.__registerForTests({ name, manifestSource: manifest, body });

    const result = (await runner.invoke({ name, inputs: {}, runAs }))._unsafeUnwrap();
    assertStatus(result, "success");
    expect(result.output).toEqual({ len: "sk-real-secret-value".length, starts_with: "sk-re" });

    // Verify audit row landed with the secret NAME (never the value).
    const calls = await tx((trx) => store.listContextCallsForRun(trx, result.runId));
    const get = calls.find((c) => c.method === "secrets.get");
    expect(get?.target).toBe(secretName);
    expect(get?.ok).toBe(true);
    // The secret value must NOT appear anywhere in the persisted call row.
    expect(JSON.stringify(get)).not.toContain("sk-real-secret-value");
  });

  it("ctx.memory.remember stages into pending_memories under the run's user", async () => {
    const name = skillName("remember");
    const manifest = `---
name: ${name}
description: a skill that writes memory
tier: wasm
inputs:
  type: object
  properties:
    fact:
      type: string
  required:
    - fact
effects:
  - writes_memory
---
`;
    const body = `
async def run(inputs, ctx):
    await ctx.memory.remember(inputs["fact"], tags=["test"])
    return {"ok": True}
`;
    const runner = await makeRunner();
    await runner.__registerForTests({ name, manifestSource: manifest, body });

    const fact = `integration-fact-${SUITE}`;
    const result = (await runner.invoke({ name, inputs: { fact }, runAs }))._unsafeUnwrap();
    assertStatus(result, "success");

    const calls = await tx((trx) => store.listContextCallsForRun(trx, result.runId));
    const remember = calls.find((c) => c.method === "memory.remember");
    expect(remember?.ok).toBe(true);

    const staged = await db
      .select()
      .from(pendingMemories)
      .where(eq(pendingMemories.userId, runAs.userId));
    expect(staged).toMatchObject([
      {
        content: fact,
        context: `from skill '${name}', tagged test`,
        source: "skill",
        skillName: name,
      },
    ]);
  });

  it("captures a Python exception against the real DB", async () => {
    const name = skillName("boom");
    const manifest = `---
name: ${name}
description: a skill that always raises
tier: wasm
inputs:
  type: object
  properties: {}
---
`;
    const body = `
async def run(inputs, ctx):
    raise RuntimeError("integration kaboom")
`;
    const runner = await makeRunner();
    await runner.__registerForTests({ name, manifestSource: manifest, body });

    const result = (await runner.invoke({ name, inputs: {}, runAs }))._unsafeUnwrap();
    assertStatus(result, "error");
    expect(result.error).toContain("integration kaboom");

    const run = await tx((trx) => store.getRun(trx, result.runId));
    expect(run?.status).toBe("error");
    expect(run?.output).toBeNull();
    expect(run?.error).toContain("integration kaboom");
  });

  it("concurrent invocations on different skills succeed independently", async () => {
    const runner = await makeRunner();
    const names = ["c-a", "c-b", "c-c"].map(skillName);
    for (const name of names) {
      await runner.__registerForTests({
        name,
        manifestSource: echoManifest(name),
        body: ECHO_BODY,
      });
    }
    const results = (
      await Promise.all(names.map((name, i) => runner.invoke({ name, inputs: { x: i }, runAs })))
    ).map((r) => r._unsafeUnwrap());
    expect(results.every((r) => r.status === "success")).toBe(true);
    expect(results.map((r) => (r.status === "success" ? r.output : r.error))).toEqual([
      { echo: 1 },
      { echo: 2 },
      { echo: 3 },
    ]);
    // Distinct run ids — no collision.
    expect(new Set(results.map((r) => r.runId)).size).toBe(3);
  });

  it("rejects an undeclared secret with not_in_allowlist (audit row persisted)", async () => {
    const name = skillName("undeclared-secret");
    const manifest = `---
name: ${name}
description: tries to access an undeclared secret
tier: wasm
inputs:
  type: object
  properties: {}
---
`;
    const body = `
async def run(inputs, ctx):
    v = await ctx.secrets.get("never_declared")
    return {"v": v}
`;
    const runner = await makeRunner();
    await runner.__registerForTests({ name, manifestSource: manifest, body });

    const result = (await runner.invoke({ name, inputs: {}, runAs }))._unsafeUnwrap();
    assertStatus(result, "error");
    expect(result.error).toContain("CtxError: not_in_allowlist:");

    const calls = await tx((trx) => store.listContextCallsForRun(trx, result.runId));
    const get = calls.find((c) => c.method === "secrets.get");
    expect(get?.ok).toBe(false);
    expect(get?.error).toBe("not_in_allowlist");
  });
});

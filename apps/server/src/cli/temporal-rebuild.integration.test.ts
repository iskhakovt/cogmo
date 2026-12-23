/// <reference path="../../test/vitest.d.ts" />

/**
 * `cogmo temporal rebuild` as a process of its own against real namespaces
 * (design/temporal-rebuild.md → Tests): what makes a namespace not empty, and
 * a `serve` on the same database, whichever Temporal it polls.
 */

import { randomUUID } from "node:crypto";
import { asc } from "drizzle-orm";
import { beforeAll, describe, expect, it } from "vitest";
import { orchestrationCutovers } from "../agent/store/schema.js";
import { db } from "../db/index.js";
import { readNamespaceContents } from "../temporal/namespace-contents.js";
import { until } from "../temporal/test/harness.js";
import { runCogmo, startCogmo } from "../test/cogmo-process.js";
import { fileDatabaseUrl } from "../test/integration-file.js";
import { connectNamespace, createNamespace } from "../test/temporal-namespace.js";

/** The namespace the file's database is handed to. */
const HANDED = `rebuild-cli-${randomUUID()}`;

const rebuild = (namespace: string) =>
  runCogmo(["temporal", "rebuild"], { TEMPORAL_NAMESPACE: namespace });
const rows = () => db.select().from(orchestrationCutovers).orderBy(asc(orchestrationCutovers.id));

/** A namespace holding what `fill` starts, once a count shows it. */
async function namespaceWith(
  fill: (client: Awaited<ReturnType<typeof connectNamespace>>["client"]) => Promise<unknown>,
): Promise<string> {
  const namespace = `rebuild-cli-${randomUUID()}`;
  await createNamespace(namespace);
  const temporal = await connectNamespace(namespace);
  try {
    await fill(temporal.client);
    await until(async () => {
      const { workflows, schedules } = await readNamespaceContents(temporal, 10_000);
      return workflows + schedules > 0;
    }, 30_000);
  } finally {
    await temporal.close();
  }
  return namespace;
}

beforeAll(async () => {
  const namespaceId = await createNamespace(HANDED);
  await db
    .insert(orchestrationCutovers)
    .values({ kind: "inngest_to_temporal", status: "done", namespaceId });
}, 60_000);

describe("cogmo temporal rebuild", { timeout: 120_000 }, () => {
  it("refuses a namespace that holds a Schedule alone", async () => {
    const namespace = await namespaceWith((client) =>
      client.schedule.create({
        scheduleId: "other-deployment",
        spec: { intervals: [{ every: "1d" }] },
        action: { type: "startWorkflow", workflowType: "never", taskQueue: "nobody" },
      }),
    );
    const before = await rows();

    const { code, stderr } = await rebuild(namespace);

    expect(stderr).toContain("is not empty: 0 workflows and 1 Schedules");
    expect(code).toBe(1);
    expect(await rows()).toEqual(before);
  });

  it("refuses a namespace that holds a closed workflow alone", async () => {
    const namespace = await namespaceWith(async (client) => {
      const handle = await client.workflow.start("never", {
        taskQueue: "nobody",
        workflowId: "closed",
      });
      await handle.terminate();
    });
    const before = await rows();

    const { code, stderr } = await rebuild(namespace);

    expect(stderr).toContain("is not empty: 1 workflows and 0 Schedules");
    expect(code).toBe(1);
    expect(await rows()).toEqual(before);
  });

  it("refuses a namespace that doesn't exist, and the one that holds the live work", async () => {
    const before = await rows();

    const missing = await rebuild(`rebuild-cli-${randomUUID()}`);
    const live = await rebuild(HANDED);

    expect(missing).toMatchObject({ code: 1, stdout: "" });
    expect(missing.stderr).toContain("has no namespace");
    expect(live).toMatchObject({ code: 1, stdout: "" });
    expect(live.stderr).toContain("holds this database's live work");
    expect(await rows()).toEqual(before);
  });

  it("refuses beside a running serve, whose DATABASE_URL carries a name of its own", async () => {
    const url = new URL(fileDatabaseUrl());
    url.searchParams.set("application_name", "mine");
    const serve = await startCogmo(["serve"], {
      TEMPORAL_NAMESPACE: HANDED,
      DATABASE_URL: url.toString(),
    });
    try {
      await serve.logged("temporal worker running");
      const empty = `rebuild-cli-${randomUUID()}`;
      await createNamespace(empty);
      const before = await rows();

      const { code, stderr } = await rebuild(empty);

      expect(stderr).toContain("A `serve` is running on this database");
      expect(code).toBe(1);
      expect(await rows()).toEqual(before);

      await serve.kill();
      // The backend outlives its client by a moment.
      await until(async () => (await rebuild(empty)).code === 0, 60_000);
      expect((await rows()).map(({ status }) => status)).toEqual(["superseded", "rearming"]);
    } finally {
      await serve.kill();
    }
  });
});

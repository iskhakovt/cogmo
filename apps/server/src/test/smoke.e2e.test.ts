/// <reference path="../../test/vitest.d.ts" />
import { execFileSync } from "node:child_process";
import type { DirectReply } from "@cogmo/contracts";
import { Client, Connection } from "@temporalio/client";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { afterAll, beforeAll, describe, expect, inject, it, vi } from "vitest";
import { debounceRouterFunction } from "../agent/debounce.js";
import {
  conversations,
  messages,
  profiles,
  systemPromptSnapshots,
  turnContexts,
  users,
} from "../agent/store/schema.js";
import * as schema from "../db/schemas.js";
import { transactor } from "../db/transactor.js";
import { buildInboundArrivedEvent } from "../temporal/events.js";
import { createRegistry } from "../temporal/flow/define.js";
import { createDispatcher, FLOW_CAPS } from "../temporal/flow/dispatcher.js";
import { DirectHttpClient } from "../transport/direct/http-client.js";
import { DrizzleTransportStore } from "../transport/store/index.js";
import {
  boundaryPending,
  channelSessions,
  channels,
  inboundMessages,
} from "../transport/store/schema.js";
import { expectDefined, expectOk } from "./assertions.js";
import { CASSETTE_CHAT_MODEL } from "./cassette-model.js";

let db: ReturnType<typeof drizzle<typeof schema>>;

beforeAll(() => {
  const databaseUrl = inject("e2eDatabaseUrl");
  db = drizzle({ connection: databaseUrl, schema });
});

afterAll(async () => {
  await db.$client.end();
});

describe("e2e smoke", () => {
  it("migrations applied — all tables queryable", async () => {
    expect(await db.select().from(users).limit(0)).toEqual([]);
    expect(await db.select().from(profiles).limit(0)).toEqual([]);
    expect(await db.select().from(conversations).limit(0)).toEqual([]);
    expect(await db.select().from(messages).limit(0)).toEqual([]);
    expect(await db.select().from(turnContexts).limit(0)).toEqual([]);
    expect(await db.select().from(systemPromptSnapshots).limit(0)).toEqual([]);
    expect(await db.select().from(channels).limit(0)).toEqual([]);
    expect(await db.select().from(channelSessions).limit(0)).toEqual([]);
    expect(await db.select().from(inboundMessages).limit(0)).toEqual([]);
  });

  it("runs the Temporal worker, polling its task queue", async () => {
    const { address, namespace, taskQueue } = inject("e2eTemporal");
    const connection = await Connection.connect({ address });
    try {
      const described = await connection.workflowService.describeTaskQueue({
        namespace,
        taskQueue: { name: taskQueue },
      });
      expect(described.pollers.length).toBeGreaterThan(0);
    } finally {
      await connection.close();
    }
  });

  it("processes one message end-to-end", async () => {
    const defaultUserId = inject("e2eDefaultUserId");

    const profileRows = await db.select({ id: profiles.id }).from(profiles).limit(1);
    const channelRows = await db.select({ id: channels.id }).from(channels).limit(1);
    const profileId = profileRows[0]!.id;
    const channelId = channelRows[0]!.id;

    const [conv] = await db
      .insert(conversations)
      .values({ userId: defaultUserId, profileId, isPrivate: true })
      .returning({ id: conversations.id });

    const [session] = await db
      .insert(channelSessions)
      .values({
        channelId,
        platformAddress: `smoke-${Date.now()}`,
        conversationId: conv!.id,
        status: "active",
        receive: "routed",
      })
      .returning({ id: channelSessions.id });

    const [inbound] = await db
      .insert(inboundMessages)
      .values({
        channelSessionId: session!.id,
        conversationId: conv!.id,
        content: "Hello integration test",
        platformTs: new Date(),
        source: "user",
        batchStatus: "pending",
      })
      .returning({ id: inboundMessages.id });

    // Announce it to the app's debounce router, the event's one consumer
    // a new conversation has, with the stack's debounce settings.
    const { address, namespace, taskQueue } = inject("e2eTemporal");
    const connection = await Connection.connect({ address });
    try {
      const dispatcher = createDispatcher({
        client: new Client({ connection, namespace }).workflow,
        taskQueue,
        registry: createRegistry([debounceRouterFunction({ idleTimeoutMs: 0, maxWaitMs: 0 })]),
        caps: FLOW_CAPS,
      });
      const emitted = await dispatcher.emit([
        buildInboundArrivedEvent({ conversationId: conv!.id, inboundMessageId: inbound!.id }),
      ]);
      expect(emitted.isOk()).toBe(true);
    } finally {
      await connection.close();
    }

    const assistantMsg = await vi.waitFor(
      async () => {
        const rows = await db.select().from(messages).where(eq(messages.conversationId, conv!.id));
        const found = rows.find((r) => r.role === "assistant");
        if (!found) throw new Error("no assistant message yet");
        return found;
      },
      { timeout: 30_000, interval: 500 },
    );

    expect(assistantMsg.content).toBeDefined();
  });

  it("answers a Direct client's turn over HTTP on its feed", async () => {
    // `cogmo direct-client add` prints the token alone on its first line.
    const added = execFileSync(
      "docker",
      ["exec", inject("appContainerId"), "node", "dist/main.js", "direct-client", "add", "smoke"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const token = added.split("\n", 1)[0]?.trim() ?? "";
    // Checked without an expect, which would print the token.
    if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error("direct-client add printed no token");
    const api = new DirectHttpClient(inject("e2eWebUrl"), token, fetch);

    const accepted = expectOk(
      await api.accept(
        {
          address: "smoke",
          text: "Hello integration test",
          sentAt: new Date(),
          idempotencyKey: "smoke-1",
        },
        AbortSignal.timeout(10_000),
      ),
    );

    let after = 0;
    let replyId: string | undefined;
    const deadline = Date.now() + 30_000;
    while (replyId === undefined && Date.now() < deadline) {
      const page = expectOk(await api.replies(after, 5, AbortSignal.timeout(10_000)));
      after = page.position;
      replyId = page.replies.find(
        (e): e is Extract<DirectReply, { kind: "reply" }> =>
          e.kind === "reply" && e.address === "smoke",
      )?.messageId;
    }
    const messageId = expectDefined(replyId, "a reply entry on the feed");

    expect(
      expectOk(await api.status(accepted.inboundMessageId, AbortSignal.timeout(10_000))),
    ).toMatchObject({
      state: "answered",
      messageId,
    });
  });

  it("bundled binary loads the LiteLLM snapshot — `cogmo model list` reports source=litellm", async () => {
    // Regression for a path-resolution bug: `litellm-data.ts` originally
    // computed the snapshot path relative to `import.meta.url`. tsup
    // flattens the build into `dist/`, so the `../../` depth in source
    // doesn't survive — bundled, the resolver looked for `/data/...`
    // instead of `/app/data/...` and silently fell back to the
    // conservative default for every model. The build-time
    // `RUN test -s data/litellm-models.json` doesn't catch this because
    // the file IS in the image; the bug is in how the bundled module
    // resolves the path.
    //
    // The e2e stack points the seeded profile at `CASSETTE_CHAT_MODEL`
    // and routes it via the e2e provider. With the snapshot loaded, the
    // resolver finds LiteLLM data for that id and the CLI prints
    // `litellm`. Without the snapshot (the regressed state), every
    // column would render `default`.
    const containerId = inject("appContainerId");
    const stdout = execFileSync(
      "docker",
      ["exec", containerId, "node", "dist/main.js", "model", "list"],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(stdout).toContain(CASSETTE_CHAT_MODEL);
    // The source column for the seeded model is either `litellm` (both
    // columns from snapshot) or `cw=litellm,mo=litellm` if some future
    // refactor splits — anything matching `litellm` proves the snapshot
    // was readable from the bundled dist path. A regression would render
    // `default` (or `cw=default,mo=default`) and miss this match.
    expect(stdout).toMatch(/litellm/);
    expect(stdout).not.toMatch(/\bdefault\b/);
  });

  it("boundary-janitor query roundtrips a Date param through postgres-js", async () => {
    // Exercises `listExpiredBoundaryPending` on the real driver. Drizzle's
    // PGLite tier accepts a JS `Date` in the parameter slot and silently
    // coerces; postgres-js's prepared-statement bind rejects anything that
    // isn't a string, throwing `ERR_INVALID_ARG_TYPE` from `Buffer.byteLength`
    // before the query leaves the client. Typed operators (`lt`/`gt`/...)
    // apply the column's `mapToDriverValue` (Date → ISO-8601 string) so the
    // bind phase sees a string — this smoke pins that contract.
    const defaultUserId = inject("e2eDefaultUserId");
    const profileRows = await db.select({ id: profiles.id }).from(profiles).limit(1);
    const channelRows = await db.select({ id: channels.id }).from(channels).limit(1);
    const profileId = profileRows[0]!.id;
    const channelId = channelRows[0]!.id;

    const [conv] = await db
      .insert(conversations)
      .values({ userId: defaultUserId, profileId, isPrivate: true })
      .returning({ id: conversations.id });

    const platformAddress = `boundary-smoke-${Date.now()}`;
    const [pending] = await db
      .insert(boundaryPending)
      .values({
        channelId,
        platformAddress,
        platformUserHandle: "boundary-smoke",
        priorConversationId: conv!.id,
        promptMessageId: "tg:boundary-smoke",
        bufferedInbounds: [],
        expiresAt: new Date(Date.now() - 5 * 60 * 1000),
      })
      .returning({ id: boundaryPending.id });
    const pendingId = pending!.id;

    const store = new DrizzleTransportStore();
    const tx = transactor(db);
    try {
      const expired = await tx((trx) =>
        store.listExpiredBoundaryPending(trx, new Date(Date.now() - 60_000), 100),
      );
      expect(expired).toContainEqual(
        expect.objectContaining({ id: pendingId, channelId, platformAddress }),
      );
    } finally {
      await db.delete(boundaryPending).where(eq(boundaryPending.id, pendingId));
    }
  });
});

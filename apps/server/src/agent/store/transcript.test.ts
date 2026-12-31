import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { Database, Transactor } from "../../db/index.js";
import { HARNESS_ROW_TAGS } from "../../llm/types.js";
import { skillRunMessages } from "../../skills/store/schema.js";
import { seedConversation, seedProfile } from "../../test/agent-store-fixtures.js";
import { expectDefined, expectOk, expectPgError } from "../../test/assertions.js";
import { createTestDatabase, truncateAll } from "../../test/pglite.js";
import { seedSkillResult } from "../../test/skill-run-fixtures.js";
import { inboundMessages } from "../../transport/store/schema.js";
import type { StoredContent, StoredMessage } from "../stored-content.js";
import type { TranscriptHead } from "../transcript-head.js";
import { SKILL_RESULTS_SHOWN } from "../turn-context.js";
import { DrizzleConversationStore } from "./conversations.js";
import { DrizzleProfileStore } from "./profiles.js";
import { conversationSummaries, messages, profiles, systemPromptSnapshots } from "./schema.js";
import { DrizzleTranscriptStore } from "./transcript.js";
import { DrizzleUserStore } from "./users.js";

let db: Database;
let tx: Transactor;
let close: () => Promise<void>;
const store = new DrizzleTranscriptStore();
const conversationStore = new DrizzleConversationStore();

beforeAll(async () => {
  ({ db, tx, close } = await createTestDatabase());
});

afterEach(async () => {
  await truncateAll(db);
});

afterAll(async () => {
  await close();
});

describe("DrizzleTranscriptStore", () => {
  describe("messages", () => {
    it("reads one message's content and model by its id", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const { id } = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: [{ type: "text", text: "Hi" }],
          lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
          firstInboundMessageId: null,
          ...stamp,
        }),
      );
      expect(await tx((trx) => store.getMessage(trx, id))).toEqual({
        content: [{ type: "text", text: "Hi" }],
        model: stamp.model,
      });
      const missing = "0190d5a0-0000-7000-8000-000000000000";
      expect(await tx((trx) => store.getMessage(trx, missing))).toBeUndefined();
    });

    it("inserts and retrieves messages in order", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "user",
          content: "Hello",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );
      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: "Hi there",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );

      const history = await tx((trx) => store.listMessages(trx, conversationId));
      expect(history).toHaveLength(2);
      expect(history.map(({ role, content }) => ({ role, content }))).toEqual([
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there" },
      ]);
    });

    it("listMessages returns messages with ids in order", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      const first = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "user",
          content: "Hello",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );
      await new Promise((r) => setTimeout(r, 2));
      const second = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: [{ type: "text", text: "Hi" }],
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );

      const list = await tx((trx) => store.listMessages(trx, conversationId));
      expect(list).toEqual([
        { id: first.id, role: "user", content: "Hello", transcriptHead: null },
        {
          id: second.id,
          role: "assistant",
          content: [{ type: "text", text: "Hi" }],
          transcriptHead: null,
        },
      ]);
    });

    it("keeps harness tags and attachment refs through a write and a reload, and rejects an unknown tag", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";
      const written: StoredMessage[] = [
        { role: "user", content: "Hello" },
        {
          role: "user",
          content: [
            { type: "text", text: "Image 1:", harness: "image_label" },
            {
              type: "image_ref",
              path: "inbound/a.jpg",
              mediaType: "image/jpeg",
              width: 800,
              height: 600,
              bytes: 1234,
              name: "a.heic",
              original: { path: "inbound/a.heic", mediaType: "image/heic" },
            },
            {
              type: "document_ref",
              path: "inbound/r.pdf",
              mediaType: "application/pdf",
              name: "report.pdf",
              bytes: 99,
            },
            { type: "text", text: "clip.mp4 is not supported", harness: "attachment_placeholder" },
          ],
        },
        {
          role: "assistant",
          content: [{ type: "tool_use", id: "t1", name: "img", input: {} }],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolUseId: "t1",
              content: "stop",
              isError: true,
              harness: "volume_nudge",
            },
          ],
        },
        {
          role: "user",
          content: [
            { type: "text", text: "Please complete your response.", harness: "continuation" },
          ],
        },
        {
          role: "assistant",
          content: [
            { type: "text", text: "Partial" },
            { type: "text", text: "\n\n[cut]", harness: "truncation_notice" },
          ],
        },
      ];
      await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          lastInboundMessageId: inboundId,
          ...stamp,
          messages: written,
          lastMessageOutputTokens: 5,
        }),
      );

      const list = await tx((trx) => store.listMessages(trx, conversationId));
      expect(list.map(({ role, content }) => ({ role, content }))).toEqual(written);

      await expect(
        tx((trx) =>
          store.insertMessage(trx, {
            conversationId,
            role: "user",
            content: [{ type: "text", text: "x", harness: "made_up" }] as never,
            lastInboundMessageId: inboundId,
            firstInboundMessageId: null,
            ...stamp,
          }),
        ),
      ).rejects.toThrow();
    });

    it("insertMessages batch inserts with tool_use/tool_result pairing", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      const result = await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "t1", name: "search", input: { q: "test" } }],
            },
            {
              role: "user",
              content: [{ type: "tool_result", toolUseId: "t1", content: "search result" }],
            },
            {
              role: "assistant",
              content: [{ type: "text", text: "Here is the answer" }],
            },
          ],
          lastInboundMessageId: inboundId,
          lastMessageInputTokens: 500,
          lastMessageOutputTokens: 120,
          ...stamp,
        }),
      );

      expect(result.id).toBeDefined();
      expect(result.id).not.toBe("");

      const history = await tx((trx) => store.listMessages(trx, conversationId));
      expect(history).toHaveLength(3);
      // Asserts on content presence rather than position — the subject here is
      // what `insertMessages` wrote, not the order `listMessages` returns it in.
      const contents = history.map((m) => m.content);
      expect(contents).toContainEqual([
        { type: "tool_use", id: "t1", name: "search", input: { q: "test" } },
      ]);
      expect(contents).toContainEqual([
        { type: "tool_result", toolUseId: "t1", content: "search result" },
      ]);
      expect(contents).toContainEqual([{ type: "text", text: "Here is the answer" }]);
    });

    // A lone surrogate in `tool_use.input` survives Zod (`input` is
    // `z.unknown()`) and reaches JSON.stringify, which escapes it as `\udXXX`
    // — a form Postgres rejects with 22P02. The turn's tool side effects have
    // already run by then, so the rejection repeats identically on every
    // retry.
    it("insertMessages persists tool_use input carrying a lone surrogate", async () => {
      const { conversationId, stamp } = await seedConversation(tx);

      await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [
            {
              role: "assistant",
              content: [
                {
                  type: "tool_use",
                  id: "t1",
                  name: "search",
                  input: { q: "bad\uD800end", "k\uDC00": "v" },
                },
              ],
            },
            { role: "assistant", content: [{ type: "text", text: "done\uD800" }] },
          ],
          lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
          lastMessageOutputTokens: 10,
          ...stamp,
        }),
      );

      const history = await tx((trx) => store.listMessages(trx, conversationId));
      const contents = history.map((m) => m.content);
      expect(contents).toContainEqual([
        { type: "tool_use", id: "t1", name: "search", input: { q: "bad�end", "k�": "v" } },
      ]);
      expect(contents).toContainEqual([{ type: "text", text: "done�" }]);
    });

    // `jsonb` keeps object keys ordered by length, then bytewise, so a
    // tool_use input written in the model's emission order reloads in a
    // different one. The loop sends every later request with the input in
    // canonical key order; the reload has to reproduce those bytes, or the
    // prompt cache misses from this call on.
    it("listMessages returns tool_use input in canonical key order, not jsonb storage order", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      // Emission order. jsonb would store the top level as
      // {model, prompt, options, aspect_ratio} and `options` as
      // {seed, loras, guidance_scale}; canonical order sorts both.
      const input = {
        prompt: "a cat",
        model: "flux",
        options: { seed: 7, guidance_scale: 3, loras: [{ weight: 1, path: "x" }] },
        aspect_ratio: "1:1",
      };

      await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [
            {
              role: "assistant",
              content: [{ type: "tool_use", id: "t1", name: "generate_image", input }],
            },
          ],
          lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
          lastMessageOutputTokens: 10,
          ...stamp,
        }),
      );

      const history = await tx((trx) => store.listMessages(trx, conversationId));
      const block = expectDefined(history[0]?.content[0]);
      // The block the loop appends: the same input with sorted keys at every depth.
      expect(JSON.stringify(block)).toBe(
        '{"type":"tool_use","id":"t1","name":"generate_image","input":{"aspect_ratio":"1:1","model":"flux","options":{"guidance_scale":3,"loras":[{"path":"x","weight":1}],"seed":7},"prompt":"a cat"}}',
      );
    });

    it("insertMessages throws on empty array", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      await expect(
        tx((trx) =>
          store.insertMessages(trx, {
            conversationId,
            messages: [],
            lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
            lastMessageOutputTokens: 0,
            ...stamp,
          }),
        ),
      ).rejects.toThrow("insertMessages requires at least one message");
    });

    it("insertMessages writes token counts onto the last message only", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [
            { role: "assistant", content: [{ type: "text", text: "first" }] },
            { role: "user", content: "follow-up" },
            { role: "assistant", content: [{ type: "text", text: "second" }] },
          ],
          lastInboundMessageId: inboundId,
          lastMessageInputTokens: 42,
          lastMessageOutputTokens: 7,
          ...stamp,
        }),
      );

      // Read the raw table: the token columns this asserts on aren't part of
      // what `listMessages` projects, so the store can't answer the question.
      const rows = await db
        .select({
          role: messages.role,
          inputTokens: messages.inputTokens,
          outputTokens: messages.outputTokens,
        })
        .from(messages)
        .where(eq(messages.conversationId, conversationId));

      // Only one row carries real token counts — the final assistant reply.
      const finalRow = rows.find((r) => r.inputTokens != null);
      expect(finalRow).toBeDefined();
      expect(finalRow!.inputTokens).toBe(42);
      expect(finalRow!.outputTokens).toBe(7);

      // Non-final rows: inputTokens null, outputTokens is the -1 sentinel.
      const otherRows = rows.filter((r) => r.inputTokens == null);
      expect(otherRows).toHaveLength(2);
      for (const r of otherRows) {
        expect(r.outputTokens).toBe(-1);
      }
    });

    describe("transcript heads", () => {
      const INBOUND = "019d0000-0000-7000-8000-000000000001";
      const HEAD: TranscriptHead = {
        length: 3,
        digest: "b".repeat(64),
        base: "a".repeat(64),
        historyStart: "019d0000-0000-7000-8000-0000000000a1",
        status: "intact",
      };

      /** Every row's head, in insertion order, decoded through the column. */
      async function heads(conversationId: string) {
        const rows = await db
          .select({ transcriptHead: messages.transcriptHead })
          .from(messages)
          .where(eq(messages.conversationId, conversationId))
          .orderBy(messages.id);
        return rows.map((r) => r.transcriptHead);
      }

      it("stores the head an assistant row carries, and none on the rest", async () => {
        const { conversationId, stamp } = await seedConversation(tx);

        await tx((trx) =>
          store.insertMessages(trx, {
            conversationId,
            messages: [
              { role: "assistant", content: [{ type: "text", text: "calling" }] },
              { role: "user", content: "tool output" },
              {
                role: "assistant",
                content: [{ type: "text", text: "done" }],
                transcriptHead: HEAD,
              },
            ],
            lastInboundMessageId: INBOUND,
            lastMessageOutputTokens: 7,
            ...stamp,
          }),
        );

        expect(await heads(conversationId)).toEqual([null, null, HEAD]);
      });

      it("returns each row's head from both history reads", async () => {
        const { conversationId, stamp } = await seedConversation(tx);
        const first = await tx((trx) =>
          store.insertMessage(trx, {
            conversationId,
            role: "user",
            content: "hello",
            lastInboundMessageId: INBOUND,
            firstInboundMessageId: null,
            ...stamp,
          }),
        );
        await tx((trx) =>
          store.insertMessages(trx, {
            conversationId,
            messages: [
              { role: "user", content: "again" },
              { role: "assistant", content: "reply", transcriptHead: HEAD },
            ],
            lastInboundMessageId: INBOUND,
            lastMessageOutputTokens: 7,
            ...stamp,
          }),
        );

        const listed = await tx((trx) => store.listMessages(trx, conversationId));
        const after = await tx((trx) => store.getHistoryAfter(trx, conversationId, first.id));

        expect(listed.map((row) => row.transcriptHead)).toEqual([null, null, HEAD]);
        expect(after.map((row) => row.transcriptHead)).toEqual([null, HEAD]);
      });

      it("refuses a malformed head on write", async () => {
        const { conversationId, stamp } = await seedConversation(tx);
        const malformed = { ...HEAD, status: "unknown" } as unknown as TranscriptHead;

        await expect(
          tx((trx) =>
            store.insertMessages(trx, {
              conversationId,
              messages: [{ role: "assistant", content: "reply", transcriptHead: malformed }],
              lastInboundMessageId: INBOUND,
              lastMessageOutputTokens: 7,
              ...stamp,
            }),
          ),
        ).rejects.toThrow(/status/);
        expect(await heads(conversationId)).toEqual([]);
      });

      it("refuses a malformed head on read", async () => {
        const { conversationId, stamp } = await seedConversation(tx);
        await tx((trx) =>
          store.insertMessages(trx, {
            conversationId,
            messages: [{ role: "assistant", content: "reply", transcriptHead: HEAD }],
            lastInboundMessageId: INBOUND,
            lastMessageOutputTokens: 7,
            ...stamp,
          }),
        );
        await db.execute(
          sql`UPDATE messages SET transcript_head = '{"junk":true}'::jsonb WHERE conversation_id = ${conversationId}`,
        );

        await expect(heads(conversationId)).rejects.toThrow(/junk|Unrecognized/);
      });

      it("refuses a head on a user row", async () => {
        const { conversationId, stamp } = await seedConversation(tx);

        const error = await tx((trx) =>
          store.insertMessages(trx, {
            conversationId,
            messages: [{ role: "user", content: "hello", transcriptHead: HEAD }],
            lastInboundMessageId: INBOUND,
            lastMessageOutputTokens: 7,
            ...stamp,
          }),
        ).then(
          () => null,
          (err: unknown) => err,
        );

        expectPgError(error, "23514", "chk_messages_transcript_head_assistant");
      });
    });

    it("lists the profiles that spoke in a user's turns, and no other user's", async () => {
      const { conversationId, userId, stamp } = await seedConversation(tx);
      const other = await tx(async (trx) => {
        const { id: otherUser } = await new DrizzleUserStore().createUser(trx);
        const profile = await new DrizzleProfileStore()
          .createProfile(trx, {
            userId: otherUser,
            name: "other",
            basePrompt: "",
            model: stamp.model,
            toolSet: [],
          })
          .then(expectOk);
        const conversation = await conversationStore.createConversation(trx, {
          userId: otherUser,
          profileId: profile.id,
          isPrivate: true,
        });
        return { profileId: profile.id, conversationId: conversation.id };
      });
      const mine = "019d0000-0000-7000-8000-000000000001";
      const unknown = "019d0000-0000-7000-8000-000000000002";
      const theirs = "019d0000-0000-7000-8000-000000000003";
      const said = (conversation: string, cursor: string, profileId: string) =>
        tx((trx) =>
          store.insertMessage(trx, {
            conversationId: conversation,
            role: "user",
            content: "Hello",
            lastInboundMessageId: cursor,
            firstInboundMessageId: null,
            model: stamp.model,
            profileId,
          }),
        );
      // A profile switched between a turn's rows is a second speaker.
      await said(conversationId, mine, stamp.profileId);
      await said(conversationId, mine, stamp.profileId);
      await said(conversationId, mine, other.profileId);
      await said(other.conversationId, theirs, other.profileId);

      const speakers = await tx((trx) =>
        store.listTurnSpeakers(trx, userId, [mine, unknown, theirs]),
      );

      expect([...speakers.keys()]).toEqual([mine]);
      expect(new Set(speakers.get(mine))).toEqual(new Set([stamp.profileId, other.profileId]));
      expect(speakers.get(mine)).toHaveLength(2);
    });

    it("getLastAssistantMessage returns most recent", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      expect(await tx((trx) => store.getLastAssistantMessage(trx, conversationId))).toBeUndefined();

      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: "first",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );
      // UUIDv7 is time-ordered per millisecond — ensure distinct timestamps
      await new Promise((r) => setTimeout(r, 2));
      const { id: secondId } = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: "second",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );

      const last = await tx((trx) => store.getLastAssistantMessage(trx, conversationId));
      expect(last?.id).toBe(secondId);
      expect(last?.lastInboundMessageId).toBe(inboundId);
    });

    it("getLastAssistantMessage skips messages a pipeline stage wrote", async () => {
      // A stage's assistant rows cursor on its `source='pipeline'` inbound.
      // Reading that as the chat cursor would mark earlier chat input answered.
      const { conversationId, stamp } = await seedConversation(tx);
      const [chatInbound] = await db
        .insert(inboundMessages)
        .values({
          source: "scheduled",
          batchStatus: "pending",
          idempotencyKey: "task-1:2026-09-12T09:00:00.000Z",
          conversationId,
          content: "briefing",
          platformTs: new Date(),
        })
        .returning({ id: inboundMessages.id });
      const chatCursor = expectDefined(chatInbound, "chat inbound").id;
      const { id: chatReplyId } = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: "chat reply",
          lastInboundMessageId: chatCursor,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );
      await new Promise((r) => setTimeout(r, 2));
      const [stageInbound] = await db
        .insert(inboundMessages)
        .values({
          source: "pipeline",
          batchStatus: "exempt",
          idempotencyKey: "pipeline:run-1:draft:0",
          conversationId,
          content: "stage prompt",
          platformTs: new Date(),
        })
        .returning({ id: inboundMessages.id });
      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "assistant",
          content: "stage output",
          lastInboundMessageId: expectDefined(stageInbound, "stage inbound").id,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );

      const last = await tx((trx) => store.getLastAssistantMessage(trx, conversationId));
      expect(last).toEqual({ id: chatReplyId, lastInboundMessageId: chatCursor });
    });

    describe("listConversationsAnsweredSince", () => {
      const bounds = {
        after: new Date("2026-12-08T11:00:00Z"),
        before: new Date("2026-12-08T12:00:00Z"),
      };
      const cursor = "019d0000-0000-7000-8000-000000000001";

      function row(args: {
        conversationId: string;
        stamp: { profileId: string; model: string };
        id: string;
        role: "user" | "assistant";
        createdAt: Date;
        lastInboundMessageId: string;
      }) {
        return {
          id: args.id,
          conversationId: args.conversationId,
          role: args.role,
          content: "row",
          lastInboundMessageId: args.lastInboundMessageId,
          outputTokens: 1,
          createdAt: args.createdAt,
          ...args.stamp,
        };
      }

      async function secondConversation(seeded: {
        userId: string;
        profileId: string;
      }): Promise<string> {
        return (
          await tx((trx) =>
            conversationStore.createConversation(trx, {
              userId: seeded.userId,
              profileId: seeded.profileId,
              isPrivate: true,
            }),
          )
        ).id;
      }

      const list = () => tx((trx) => store.listConversationsAnsweredSince(trx, bounds));

      it("is empty on a database with no reply", async () => {
        expect(await list()).toEqual([]);
      });

      it("lists each conversation's newest chat reply inside the bounds, ordered by reply id", async () => {
        const seeded = await seedConversation(tx);
        const other = await secondConversation(seeded);
        await db.insert(messages).values([
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000a1",
            role: "assistant",
            createdAt: new Date("2026-12-08T11:10:00Z"),
            lastInboundMessageId: cursor,
          }),
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000a3",
            role: "assistant",
            createdAt: new Date("2026-12-08T11:30:00Z"),
            lastInboundMessageId: cursor,
          }),
          // A user row after the reply leaves the reply the newest chat reply.
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000a4",
            role: "user",
            createdAt: new Date("2026-12-08T11:40:00Z"),
            lastInboundMessageId: cursor,
          }),
          row({
            ...seeded,
            conversationId: other,
            id: "019d0000-0000-7000-8000-0000000000a2",
            role: "assistant",
            createdAt: new Date("2026-12-08T11:20:00Z"),
            lastInboundMessageId: cursor,
          }),
        ]);

        expect(await list()).toEqual([
          { conversationId: other, messageId: "019d0000-0000-7000-8000-0000000000a2" },
          {
            conversationId: seeded.conversationId,
            messageId: "019d0000-0000-7000-8000-0000000000a3",
          },
        ]);
      });

      it("excludes a reply created exactly at the lower bound, and includes one a millisecond after", async () => {
        const seeded = await seedConversation(tx);
        const other = await secondConversation(seeded);
        await db.insert(messages).values([
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000b1",
            role: "assistant",
            createdAt: bounds.after,
            lastInboundMessageId: cursor,
          }),
          row({
            ...seeded,
            conversationId: other,
            id: "019d0000-0000-7000-8000-0000000000b2",
            role: "assistant",
            createdAt: new Date(bounds.after.getTime() + 1),
            lastInboundMessageId: cursor,
          }),
        ]);

        expect(await list()).toEqual([
          { conversationId: other, messageId: "019d0000-0000-7000-8000-0000000000b2" },
        ]);
      });

      it("excludes a reply created exactly at the upper bound, and includes one a millisecond before", async () => {
        const seeded = await seedConversation(tx);
        const other = await secondConversation(seeded);
        await db.insert(messages).values([
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000f1",
            role: "assistant",
            createdAt: bounds.before,
            lastInboundMessageId: cursor,
          }),
          row({
            ...seeded,
            conversationId: other,
            id: "019d0000-0000-7000-8000-0000000000f2",
            role: "assistant",
            createdAt: new Date(bounds.before.getTime() - 1),
            lastInboundMessageId: cursor,
          }),
        ]);

        expect(await list()).toEqual([
          { conversationId: other, messageId: "019d0000-0000-7000-8000-0000000000f2" },
        ]);
      });

      it("chooses the newest reply among rows before the upper bound", async () => {
        const seeded = await seedConversation(tx);
        await db.insert(messages).values([
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000f3",
            role: "assistant",
            createdAt: new Date("2026-12-08T11:30:00Z"),
            lastInboundMessageId: cursor,
          }),
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000f4",
            role: "assistant",
            createdAt: new Date("2026-12-08T12:30:00Z"),
            lastInboundMessageId: cursor,
          }),
        ]);

        expect(await list()).toEqual([
          {
            conversationId: seeded.conversationId,
            messageId: "019d0000-0000-7000-8000-0000000000f3",
          },
        ]);
      });

      it("bounds the newest reply only: an older reply in the window never stands in for it", async () => {
        const seeded = await seedConversation(tx);
        await db.insert(messages).values([
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000c1",
            role: "assistant",
            createdAt: new Date("2026-12-08T11:30:00Z"),
            lastInboundMessageId: cursor,
          }),
          // Newer by id, older by created_at: two transactions that overlapped.
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000c2",
            role: "assistant",
            createdAt: new Date("2026-12-08T10:30:00Z"),
            lastInboundMessageId: cursor,
          }),
        ]);

        expect(await list()).toEqual([]);
      });

      it("skips replies a pipeline stage wrote, as getLastAssistantMessage does", async () => {
        const seeded = await seedConversation(tx);
        const [stageInbound] = await db
          .insert(inboundMessages)
          .values({
            source: "pipeline",
            batchStatus: "exempt",
            idempotencyKey: "pipeline:run-1:draft:0",
            conversationId: seeded.conversationId,
            content: "stage prompt",
            platformTs: new Date(),
          })
          .returning({ id: inboundMessages.id });
        await db.insert(messages).values([
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000d1",
            role: "assistant",
            createdAt: new Date("2026-12-08T11:10:00Z"),
            lastInboundMessageId: cursor,
          }),
          row({
            ...seeded,
            id: "019d0000-0000-7000-8000-0000000000d2",
            role: "assistant",
            createdAt: new Date("2026-12-08T11:20:00Z"),
            lastInboundMessageId: expectDefined(stageInbound, "stage inbound").id,
          }),
        ]);

        expect(await list()).toEqual([
          {
            conversationId: seeded.conversationId,
            messageId: "019d0000-0000-7000-8000-0000000000d1",
          },
        ]);
      });
    });

    it("listMessages returns empty array for no messages", async () => {
      const { conversationId } = await seedConversation(tx);
      expect(await tx((trx) => store.listMessages(trx, conversationId))).toEqual([]);
    });

    it("insertMessages persists both token counts and getLastTokens returns them", async () => {
      // After a turn with input=N, output=M, getLastTokens should report
      // both — the fast path needs both terms to estimate next-turn input.
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [{ role: "assistant", content: [{ type: "text", text: "response" }] }],
          lastInboundMessageId: inboundId,
          lastMessageInputTokens: 5432,
          lastMessageOutputTokens: 321,
          ...stamp,
        }),
      );

      expect(await tx((trx) => store.getLastTokens(trx, conversationId))).toEqual({
        inputTokens: 5432,
        outputTokens: 321,
      });
    });

    it("getLastTokens returns null when no assistant messages", async () => {
      const { conversationId } = await seedConversation(tx);
      expect(await tx((trx) => store.getLastTokens(trx, conversationId))).toBeUndefined();
    });

    it("getLastTokens returns the most recent assistant row's tokens", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [{ role: "assistant", content: [{ type: "text", text: "first" }] }],
          lastInboundMessageId: inboundId,
          lastMessageInputTokens: 1000,
          lastMessageOutputTokens: 100,
          ...stamp,
        }),
      );
      await new Promise((r) => setTimeout(r, 2));
      await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [{ role: "assistant", content: [{ type: "text", text: "second" }] }],
          lastInboundMessageId: inboundId,
          lastMessageInputTokens: 2000,
          lastMessageOutputTokens: 200,
          ...stamp,
        }),
      );

      expect(await tx((trx) => store.getLastTokens(trx, conversationId))).toEqual({
        inputTokens: 2000,
        outputTokens: 200,
      });
    });

    it("insertMessage (singular) stores the -1 sentinel for outputTokens", async () => {
      // Singular insertMessage is used for the user row the orchestrator
      // writes up front — it has no output count, so the sentinel -1 is
      // stored. (The fast path only reads the last *assistant* row, so this
      // is never returned by getLastTokens — but we still prove it on disk.)
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "user",
          content: "no tokens",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );

      const rows = await db
        .select({ outputTokens: messages.outputTokens })
        .from(messages)
        .where(eq(messages.conversationId, conversationId));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.outputTokens).toBe(-1);

      // And getLastTokens still returns null — no assistant row exists.
      expect(await tx((trx) => store.getLastTokens(trx, conversationId))).toBeUndefined();
    });

    it("refuses a role other than user or assistant", async () => {
      const { conversationId, stamp } = await seedConversation(tx);

      // Adversarial setup: past the store, whose types admit only the two roles.
      await expect(
        db.execute(sql`
          INSERT INTO messages
            (conversation_id, role, content, profile_id, model, last_inbound_message_id, output_tokens)
          VALUES (${conversationId}, 'system', '"x"', ${stamp.profileId}, ${stamp.model},
            '019d0000-0000-7000-8000-000000000001', -1)
        `),
      ).rejects.toMatchObject({
        cause: { message: expect.stringMatching(/invalid input value for enum message_role/) },
      });
    });
  });

  describe("late replies", () => {
    // Inbound ids in arrival order: UUIDv7s compare as their bytes.
    const IN_1 = "019d0000-0000-7000-8000-000000000001";
    const IN_2 = "019d0000-0000-7000-8000-000000000002";
    const IN_3 = "019d0000-0000-7000-8000-000000000003";
    const IN_4 = "019d0000-0000-7000-8000-000000000004";

    /** A user row on `cursor`; `first` is the batch's first inbound on a turn row. */
    async function userRow(
      conversationId: string,
      stamp: { profileId: string; model: string },
      cursor: string,
      first: string | null,
      content: StoredContent,
    ): Promise<string> {
      const { id } = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "user",
          content,
          lastInboundMessageId: cursor,
          firstInboundMessageId: first,
          ...stamp,
        }),
      );
      return id;
    }

    it("insertMessage stores the batch's first inbound", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const id = await userRow(conversationId, stamp, IN_2, IN_1, "words");

      const [row] = await db
        .select({ first: messages.firstInboundMessageId })
        .from(messages)
        .where(eq(messages.id, id));
      expect(row).toEqual({ first: IN_1 });
    });

    it("findUserMessage returns the conversation's user row by id", async () => {
      const { userId, profileId, conversationId, stamp } = await seedConversation(tx);
      const other = await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      );
      const own = await userRow(conversationId, stamp, IN_2, null, "words");
      const elsewhere = await userRow(other.id, stamp, IN_3, null, "words");
      const { id: assistant } = await tx((trx) =>
        store.insertMessages(trx, {
          conversationId,
          messages: [{ role: "assistant", content: [{ type: "text", text: "reply" }] }],
          lastInboundMessageId: IN_4,
          lastMessageOutputTokens: 1,
          ...stamp,
        }),
      );

      expect(await tx((trx) => store.findUserMessage(trx, conversationId, own))).toMatchObject({
        id: own,
      });
      expect(
        await tx((trx) => store.findUserMessage(trx, conversationId, elsewhere)),
      ).toBeUndefined();
      expect(
        await tx((trx) => store.findUserMessage(trx, conversationId, assistant)),
      ).toBeUndefined();
    });

    it("getMessageStamp returns the profile and model a row is stamped with", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const { id } = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "user",
          content: "words",
          lastInboundMessageId: IN_1,
          firstInboundMessageId: null,
          profileId: stamp.profileId,
          model: "stamped-model",
        }),
      );

      expect(await tx((trx) => store.getMessageStamp(trx, id))).toEqual({
        profileId: stamp.profileId,
        model: "stamped-model",
      });
      expect(
        await tx((trx) => store.getMessageStamp(trx, "019d0000-0000-7000-8000-0000000000ff")),
      ).toBeUndefined();
    });
  });

  describe("turn reads", () => {
    const TURN_1 = "019d0000-0000-7000-8000-0000000000a1";
    const TURN_2 = "019d0000-0000-7000-8000-0000000000a2";
    const UNANSWERED = "019d0000-0000-7000-8000-0000000000a3";

    /** Turn 1 answered, an unanswered turn, then turn 2 answered; the answered turns' first rows. */
    async function threeTurns(conversationId: string, stamp: { profileId: string; model: string }) {
      const write = (role: "user" | "assistant", cursor: string, content: string) =>
        tx((trx) =>
          store.insertMessage(trx, {
            conversationId,
            role,
            content,
            lastInboundMessageId: cursor,
            firstInboundMessageId: null,
            ...stamp,
          }),
        );
      const first1 = await write("user", TURN_1, "one");
      await write("assistant", TURN_1, "reply one");
      await write("user", UNANSWERED, "lost");
      const first2 = await write("user", TURN_2, "two");
      await write("assistant", TURN_2, "reply two");
      return { first1: first1.id, first2: first2.id };
    }

    it("lists the rows of the named turns only, in order, with their cursors", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      await threeTurns(conversationId, stamp);

      const rows = await tx((trx) => store.listTurnMessages(trx, conversationId, [TURN_2, TURN_1]));

      expect(rows.map((r) => [r.cursor, r.content])).toEqual([
        [TURN_1, "one"],
        [TURN_1, "reply one"],
        [TURN_2, "two"],
        [TURN_2, "reply two"],
      ]);
      expect(await tx((trx) => store.listTurnMessages(trx, conversationId, []))).toEqual([]);
    });

    it("gives when a message was written, and throws for a row that isn't there", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const { first1 } = await threeTurns(conversationId, stamp);
      const [row] = await tx((trx) => store.listTurnMessages(trx, conversationId, [TURN_1]));
      const createdAt = await tx((trx) => store.getMessageCreatedAt(trx, first1));

      expect(row?.content).toBe("one");
      expect(Math.abs(Date.now() - createdAt.getTime())).toBeLessThan(60_000);
      await expect(tx((trx) => store.getMessageCreatedAt(trx, UNANSWERED))).rejects.toThrow();
    });

    it("lists the user rows after a reply with their cursors", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const cursor = (n: number) => `019d0000-0000-7000-8000-0000000000b${n}`;
      const write = (role: "user" | "assistant", n: number, content: string) =>
        tx((trx) =>
          store.insertMessage(trx, {
            conversationId,
            role,
            content,
            lastInboundMessageId: cursor(n),
            firstInboundMessageId: null,
            ...stamp,
          }),
        );
      await write("user", 1, "one");
      const reply = await write("assistant", 1, "reply one");
      await write("user", 2, "failed earlier");
      await write("user", 3, "refused");
      const latest = await write("user", 4, "written since");
      const unanswered = (afterMessageId: string | null) =>
        tx((trx) => store.listUserRowsAfter(trx, { conversationId, afterMessageId }));

      expect((await unanswered(reply.id)).map((r) => [r.cursor, r.content])).toEqual([
        [cursor(2), "failed earlier"],
        [cursor(3), "refused"],
        [cursor(4), "written since"],
      ]);
      expect((await unanswered(null)).map((r) => r.content)).toEqual([
        "one",
        "failed earlier",
        "refused",
        "written since",
      ]);
      expect(await unanswered(latest.id)).toEqual([]);
    });

    it("finds the turn answered last before a turn's first row, past an unanswered one", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const { first1, first2 } = await threeTurns(conversationId, stamp);

      expect(await tx((trx) => store.findAnsweredCursorBefore(trx, conversationId, first2))).toBe(
        TURN_1,
      );
      expect(
        await tx((trx) => store.findAnsweredCursorBefore(trx, conversationId, first1)),
      ).toBeUndefined();
    });
  });

  describe("getLastMessageTime", () => {
    it("returns the most recent message timestamp", async () => {
      const { conversationId, stamp } = await seedConversation(tx);
      const inboundId = "019d0000-0000-7000-8000-000000000001";

      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "user",
          content: "hello",
          lastInboundMessageId: inboundId,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );

      const time = await tx((trx) => store.getLastMessageTime(trx, conversationId));
      expect(time).toBeInstanceOf(Date);
    });

    it("getLastMessageTimes returns each conversation's, leaving out one with no messages", async () => {
      const { conversationId: silent, userId, profileId, stamp } = await seedConversation(tx);
      const { id: conversationId } = await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      );
      for (const content of ["first", "second"]) {
        await tx((trx) =>
          store.insertMessage(trx, {
            conversationId,
            role: "user",
            content,
            lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
            firstInboundMessageId: null,
            ...stamp,
          }),
        );
      }

      const last = await tx((trx) => store.getLastMessageTime(trx, conversationId));
      const times = await tx((trx) => store.getLastMessageTimes(trx, [conversationId, silent]));
      expect([...times]).toEqual([[conversationId, last]]);
      expect(await tx((trx) => store.getLastMessageTimes(trx, []))).toEqual(new Map());
    });

    it("returns undefined for conversation with no messages", async () => {
      const { conversationId } = await seedConversation(tx);
      const time = await tx((trx) => store.getLastMessageTime(trx, conversationId));
      expect(time).toBeUndefined();
    });
  });
});

describe("conversation summaries", () => {
  const INBOUND = "019d0000-0000-7000-8000-0000000000ff";

  async function seedMessages(
    conversationId: string,
    stamp: { profileId: string; model: string },
    count: number,
  ): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const row = await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: i % 2 === 0 ? "user" : "assistant",
          content: `m${i}`,
          lastInboundMessageId: INBOUND,
          firstInboundMessageId: null,
          ...stamp,
        }),
      );
      ids.push(row.id);
    }
    return ids;
  }

  it("returns undefined before a conversation has ever been compacted", async () => {
    const { conversationId } = await seedConversation(tx);
    await expect(tx((trx) => store.getLatestSummary(trx, conversationId))).resolves.toBeUndefined();
  });

  it("returns the newest summary when several have been appended", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const ids = await seedMessages(conversationId, stamp, 4);

    await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId,
        summary: "first pass",
        throughMessageId: expectDefined(ids[0]),
        messagesSummarized: 1,
        model: "claude-haiku-4-5",
        source: "turn",
      }),
    );
    await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId,
        summary: "second pass",
        throughMessageId: expectDefined(ids[2]),
        messagesSummarized: 3,
        model: "claude-haiku-4-5",
        source: "manual",
      }),
    );

    const latest = expectDefined(await tx((trx) => store.getLatestSummary(trx, conversationId)));
    expect(latest.summary).toBe("second pass");
    expect(latest.throughMessageId).toBe(ids[2]);
    expect(latest.messagesSummarized).toBe(3);
    expect(latest.source).toBe("manual");
  });

  it("returns the widest summary even when a narrower one was inserted later", async () => {
    // The discriminating case: insertion order and coverage order disagree.
    // Ordering by `id` would return the narrower row here and orphan the wider
    // one, silently re-including messages it already covers.
    const { conversationId, stamp } = await seedConversation(tx);
    const ids = await seedMessages(conversationId, stamp, 4);

    await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId,
        summary: "wider, written first",
        throughMessageId: expectDefined(ids[2]),
        messagesSummarized: 3,
        model: "claude-haiku-4-5",
        source: "turn",
      }),
    );
    await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId,
        summary: "narrower, written second",
        throughMessageId: expectDefined(ids[0]),
        messagesSummarized: 1,
        model: "claude-haiku-4-5",
        source: "manual",
      }),
    );

    const latest = expectDefined(await tx((trx) => store.getLatestSummary(trx, conversationId)));
    expect(latest.summary).toBe("wider, written first");
    expect(latest.throughMessageId).toBe(ids[2]);
  });

  it("scopes the latest-summary read to its own conversation", async () => {
    const { userId, profileId, conversationId, stamp } = await seedConversation(tx);
    const other = (
      await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      )
    ).id;
    const ids = await seedMessages(conversationId, stamp, 2);

    await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId,
        summary: "belongs to the first",
        throughMessageId: expectDefined(ids[0]),
        messagesSummarized: 1,
        model: "claude-haiku-4-5",
        source: "turn",
      }),
    );

    await expect(tx((trx) => store.getLatestSummary(trx, other))).resolves.toBeUndefined();
  });

  it("recovers the existing row when the same cutoff is written twice", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const ids = await seedMessages(conversationId, stamp, 2);
    const params = {
      conversationId,
      summary: "written once",
      throughMessageId: expectDefined(ids[0]),
      messagesSummarized: 1,
      model: "claude-haiku-4-5",
      source: "turn" as const,
    };

    const first = await tx((trx) => store.insertOrRecoverSummary(trx, params));
    const second = await tx((trx) =>
      store.insertOrRecoverSummary(trx, { ...params, summary: "a retry's text" }),
    );

    expect(first.kind).toBe("new");
    expect(second.kind).toBe("recovered");
    expect(second.row.id).toBe(first.row.id);
    // The conflict arm is a no-op SET, so a retry can't rewrite a committed
    // summary — the stored text stays whatever the winning insert wrote.
    expect(second.row.summary).toBe("written once");

    const rows = await tx((trx) =>
      trx
        .select()
        .from(conversationSummaries)
        .where(eq(conversationSummaries.conversationId, conversationId)),
    );
    expect(rows).toHaveLength(1);
  });

  it("reads the summary through a given cutoff, older ones included", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const ids = await seedMessages(conversationId, stamp, 4);
    for (const [cutoff, text] of [
      [ids[0], "first pass"],
      [ids[2], "second pass"],
    ] as const) {
      await tx((trx) =>
        store.insertOrRecoverSummary(trx, {
          conversationId,
          summary: text,
          throughMessageId: expectDefined(cutoff),
          messagesSummarized: 1,
          model: "claude-haiku-4-5",
          source: "turn",
        }),
      );
    }

    const older = await tx((trx) =>
      store.getSummaryThrough(trx, conversationId, expectDefined(ids[0])),
    );
    const none = await tx((trx) =>
      store.getSummaryThrough(trx, conversationId, expectDefined(ids[1])),
    );

    expect(older?.summary).toBe("first pass");
    expect(none).toBeUndefined();
  });

  it("lets the same cutoff be reused across different conversations", async () => {
    const { userId, profileId, conversationId, stamp } = await seedConversation(tx);
    const other = (
      await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      )
    ).id;
    const ids = await seedMessages(conversationId, stamp, 1);
    const otherIds = await seedMessages(other, stamp, 1);

    const first = await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId,
        summary: "a",
        throughMessageId: expectDefined(ids[0]),
        messagesSummarized: 1,
        model: "claude-haiku-4-5",
        source: "turn",
      }),
    );
    const second = await tx((trx) =>
      store.insertOrRecoverSummary(trx, {
        conversationId: other,
        summary: "b",
        throughMessageId: expectDefined(otherIds[0]),
        messagesSummarized: 1,
        model: "claude-haiku-4-5",
        source: "turn",
      }),
    );

    expect(first.kind).toBe("new");
    expect(second.kind).toBe("new");
  });

  it("returns only messages after the cutoff, in order, with their ids", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const ids = await seedMessages(conversationId, stamp, 5);

    const after = await tx((trx) =>
      store.getHistoryAfter(trx, conversationId, expectDefined(ids[1])),
    );

    expect(after.map((m) => m.id)).toEqual(ids.slice(2));
    expect(after.map((m) => m.content)).toEqual(["m2", "m3", "m4"]);
  });

  it("returns nothing when the cutoff is the newest message", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const ids = await seedMessages(conversationId, stamp, 3);

    const after = await tx((trx) =>
      store.getHistoryAfter(trx, conversationId, expectDefined(ids[2])),
    );

    expect(after).toEqual([]);
  });

  it("excludes another conversation's messages from the after-cutoff read", async () => {
    const { userId, profileId, conversationId, stamp } = await seedConversation(tx);
    const other = (
      await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      )
    ).id;
    const ids = await seedMessages(conversationId, stamp, 2);
    await seedMessages(other, stamp, 2);

    const after = await tx((trx) =>
      store.getHistoryAfter(trx, conversationId, expectDefined(ids[0])),
    );

    expect(after.map((m) => m.id)).toEqual([ids[1]]);
  });
});

describe("turn contexts", () => {
  const INBOUND = "019d0000-0000-7000-8000-0000000000fe";
  const CONTEXT = {
    recalledMemories: ["runs Proxmox"],
    voiceMode: false,
    channelTypes: [],
    announcedCoreMemoryBlocks: [
      { profileClass: null, key: "identity", updatedAt: "2026-09-27T10:01:00.000Z" },
    ],
  };

  async function seedUserRow() {
    const seeded = await seedConversation(tx);
    return { ...seeded, row: await insertUserRow(seeded.conversationId, seeded.stamp) };
  }

  /** A user row on `INBOUND`, with the `created_at` the database gave it. */
  async function insertUserRow(
    conversationId: string,
    stamp: { profileId: string; model: string },
  ): Promise<{ id: string; createdAt: Date }> {
    const { id } = await tx((trx) =>
      store.insertMessage(trx, {
        conversationId,
        role: "user",
        content: "hello",
        lastInboundMessageId: INBOUND,
        firstInboundMessageId: null,
        ...stamp,
      }),
    );
    const [row] = await tx((trx) =>
      trx
        .select({ id: messages.id, createdAt: messages.createdAt })
        .from(messages)
        .where(eq(messages.id, id)),
    );
    return expectDefined(row, "inserted user row");
  }

  it("stores a turn context and lists it by message", async () => {
    const { conversationId, row } = await seedUserRow();

    const stored = await tx((trx) =>
      store.insertOrRecoverTurnContext(trx, {
        messageId: row.id,
        rendered: "<turn_context>first</turn_context>\n\n",
        context: CONTEXT,
      }),
    );

    expect(stored).toEqual({
      kind: "new",
      row: {
        messageId: row.id,
        rendered: "<turn_context>first</turn_context>\n\n",
        context: CONTEXT,
      },
    });
    await expect(tx((trx) => store.listTurnContexts(trx, conversationId, null))).resolves.toEqual([
      stored.row,
    ]);
  });

  it("recovers the stored text when the same message is written twice", async () => {
    const { conversationId, row } = await seedUserRow();
    const first = await tx((trx) =>
      store.insertOrRecoverTurnContext(trx, {
        messageId: row.id,
        rendered: "first attempt",
        context: CONTEXT,
      }),
    );

    const retry = await tx((trx) =>
      store.insertOrRecoverTurnContext(trx, {
        messageId: row.id,
        rendered: "a retry rendered at another minute",
        context: { ...CONTEXT, recalledMemories: [] },
      }),
    );

    expect(retry).toEqual({ kind: "recovered", row: first.row });
    const rows = await tx((trx) => store.listTurnContexts(trx, conversationId, null));
    expect(rows).toHaveLength(1);
  });

  it("reads a message's stored turn context, and none for a message without one", async () => {
    const { conversationId, stamp, row } = await seedUserRow();
    const bare = await insertUserRow(conversationId, stamp);
    const stored = await tx((trx) =>
      store.insertOrRecoverTurnContext(trx, {
        messageId: row.id,
        rendered: "<turn_context>first</turn_context>\n\n",
        context: CONTEXT,
      }),
    );

    await expect(tx((trx) => store.getTurnContext(trx, row.id))).resolves.toEqual(stored.row);
    await expect(tx((trx) => store.getTurnContext(trx, bare.id))).resolves.toBeUndefined();
  });

  it("lists a conversation's turn contexts after the cutoff, and no other conversation's", async () => {
    const { userId, profileId, conversationId, stamp, row: a } = await seedUserRow();
    // A reply in between, which has no turn context.
    const reply = await tx((trx) =>
      store.insertMessage(trx, {
        conversationId,
        role: "assistant",
        content: "reply",
        lastInboundMessageId: INBOUND,
        firstInboundMessageId: null,
        ...stamp,
      }),
    );
    const b = await insertUserRow(conversationId, stamp);
    const other = (
      await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      )
    ).id;
    const c = await insertUserRow(other, stamp);
    for (const row of [a, b, c]) {
      await tx((trx) =>
        store.insertOrRecoverTurnContext(trx, {
          messageId: row.id,
          rendered: row.id,
          context: CONTEXT,
        }),
      );
    }

    async function listed(conversation: string, afterMessageId: string | null) {
      const rows = await tx((trx) => store.listTurnContexts(trx, conversation, afterMessageId));
      return rows.map((r) => r.messageId).toSorted();
    }
    expect(await listed(conversationId, null)).toEqual([a.id, b.id].toSorted());
    // The cutoff is exclusive, as `getHistoryAfter`'s is.
    expect(await listed(conversationId, a.id)).toEqual([b.id]);
    expect(await listed(conversationId, reply.id)).toEqual([b.id]);
    expect(await listed(conversationId, b.id)).toEqual([]);
    expect(await listed(other, null)).toEqual([c.id]);
  });

  it("refuses a context for a message that doesn't exist", async () => {
    await expect(
      tx((trx) =>
        store.insertOrRecoverTurnContext(trx, {
          messageId: "019d0000-0000-7000-8000-000000000999",
          rendered: "orphan",
          context: CONTEXT,
        }),
      ),
    ).rejects.toThrow();
  });

  it("validates the context at the store boundary, on write and on read", async () => {
    const { conversationId, row } = await seedUserRow();
    await expect(
      tx((trx) =>
        store.insertOrRecoverTurnContext(trx, {
          messageId: row.id,
          rendered: "bad",
          context: { recalledMemories: "not a list" } as never,
        }),
      ),
    ).rejects.toThrow();

    // A row written behind the store's back fails when read.
    await db.execute(
      sql`INSERT INTO turn_contexts (message_id, rendered, context) VALUES (${row.id}, 'raw', '{"voiceMode": "yes"}'::jsonb)`,
    );
    await expect(tx((trx) => store.listTurnContexts(trx, conversationId, null))).rejects.toThrow();
  });

  it("reads a row that announced nothing, as every row before versioned announcements did", async () => {
    const { conversationId, row } = await seedUserRow();
    await db.execute(
      sql`INSERT INTO turn_contexts (message_id, rendered, context) VALUES (${row.id}, 'raw', '{"recalledMemories": [], "voiceMode": false, "channelTypes": [], "announcedCoreMemoryBlocks": []}'::jsonb)`,
    );

    const [stored] = await tx((trx) => store.listTurnContexts(trx, conversationId, null));
    expect(stored?.context.announcedCoreMemoryBlocks).toEqual([]);
  });

  it("finds a turn's user row by its inbound, not a later tool result, in its own conversation", async () => {
    const { userId, profileId, conversationId, stamp, row } = await seedUserRow();
    // The turn's reply and its tool results cursor on the same inbound, the
    // tool results as later user rows, and must not be the one found.
    await tx((trx) =>
      store.insertMessages(trx, {
        conversationId,
        lastInboundMessageId: INBOUND,
        ...stamp,
        messages: [
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "web_search", input: {} }],
          },
          {
            role: "user",
            content: [{ type: "tool_result", toolUseId: "t1", content: "search result" }],
          },
          { role: "assistant", content: "reply" },
        ],
        lastMessageOutputTokens: 12,
      }),
    );
    // Another conversation's row on the same cursor stays out of it.
    const other = (
      await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      )
    ).id;
    const otherRow = await insertUserRow(other, stamp);

    await expect(
      tx((trx) => store.findUserMessageByInbound(trx, conversationId, INBOUND)),
    ).resolves.toEqual({ id: row.id, createdAt: row.createdAt });
    await expect(tx((trx) => store.findUserMessageByInbound(trx, other, INBOUND))).resolves.toEqual(
      { id: otherRow.id, createdAt: otherRow.createdAt },
    );
    await expect(
      tx((trx) =>
        store.findUserMessageByInbound(trx, conversationId, "019d0000-0000-7000-8000-000000000999"),
      ),
    ).resolves.toBeUndefined();
  });

  it("finds the newer of two user rows on one inbound", async () => {
    // A re-run insert leaves two; the turn that wrote the second is the one
    // looking.
    const { conversationId, stamp } = await seedUserRow();
    const second = await insertUserRow(conversationId, stamp);

    await expect(
      tx((trx) => store.findUserMessageByInbound(trx, conversationId, INBOUND)),
    ).resolves.toEqual({ id: second.id, createdAt: second.createdAt });
  });

  it("finds the turn row past a later continuation prompt and nudge on its cursor", async () => {
    const { conversationId, stamp, row } = await seedUserRow();
    await tx((trx) =>
      store.insertMessages(trx, {
        conversationId,
        lastInboundMessageId: INBOUND,
        ...stamp,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "Please complete your response.", harness: "continuation" },
            ],
          },
          {
            role: "assistant",
            content: [{ type: "tool_use", id: "t1", name: "img", input: {} }],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", toolUseId: "t1", content: "stop", harness: "volume_nudge" },
            ],
          },
          { role: "assistant", content: "reply" },
        ],
        lastMessageOutputTokens: 12,
      }),
    );

    await expect(
      tx((trx) => store.findUserMessageByInbound(trx, conversationId, INBOUND)),
    ).resolves.toEqual({ id: row.id, createdAt: row.createdAt });
  });

  it("finds a turn row whose content is a block array without a harness tag", async () => {
    const { conversationId, stamp } = await seedUserRow();
    const { id } = await tx((trx) =>
      store.insertMessage(trx, {
        conversationId,
        role: "user",
        content: [{ type: "text", text: "look at this" }],
        lastInboundMessageId: INBOUND,
        firstInboundMessageId: null,
        ...stamp,
      }),
    );

    const found = await tx((trx) => store.findUserMessageByInbound(trx, conversationId, INBOUND));
    expect(found?.id).toBe(id);
  });

  it.each(HARNESS_ROW_TAGS)("skips a later user row carrying a %s block", async (tag) => {
    const { conversationId, stamp, row } = await seedUserRow();
    await tx((trx) =>
      store.insertMessage(trx, {
        conversationId,
        role: "user",
        content: [{ type: "text", text: "x", harness: tag }],
        lastInboundMessageId: INBOUND,
        firstInboundMessageId: null,
        ...stamp,
      }),
    );

    const found = await tx((trx) => store.findUserMessageByInbound(trx, conversationId, INBOUND));
    expect(found?.id).toBe(row.id);
  });
});

describe("system prompt snapshots", () => {
  async function userRow(conversationId: string, stamp: { profileId: string; model: string }) {
    return (
      await tx((trx) =>
        store.insertMessage(trx, {
          conversationId,
          role: "user",
          content: "hello",
          lastInboundMessageId: "019d0000-0000-7000-8000-0000000000fe",
          firstInboundMessageId: null,
          ...stamp,
        }),
      )
    ).id;
  }

  function snapshot(conversationId: string, openedBy: string, rendered: string) {
    return {
      conversationId,
      openedBy,
      historyStart: openedBy,
      rendered,
      configDigest: `digest of ${rendered}`,
      attachmentCutoff: null,
      reason: "first_turn" as const,
    };
  }

  it("stores the snapshot a turn opens and reads it back as the conversation's latest", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const opener = await userRow(conversationId, stamp);

    const { kind, row } = await tx((trx) =>
      store.insertOrRecoverSystemPromptSnapshot(trx, snapshot(conversationId, opener, "first")),
    );

    expect(kind).toBe("new");
    expect(row).toMatchObject(snapshot(conversationId, opener, "first"));
    expect(row.createdAt).toBeInstanceOf(Date);
    await expect(
      tx((trx) => store.getLatestSystemPromptSnapshot(trx, conversationId)),
    ).resolves.toEqual(row);
  });

  it("recovers the stored row when the same turn opens an epoch twice", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const opener = await userRow(conversationId, stamp);
    const first = await tx((trx) =>
      store.insertOrRecoverSystemPromptSnapshot(trx, snapshot(conversationId, opener, "first")),
    );

    const retry = await tx((trx) =>
      store.insertOrRecoverSystemPromptSnapshot(trx, snapshot(conversationId, opener, "retry")),
    );

    expect(first.kind).toBe("new");
    expect(retry).toEqual({ kind: "recovered", row: first.row });
    const rows = await db.select().from(systemPromptSnapshots);
    expect(rows).toHaveLength(1);
  });

  it("returns the epoch opened latest in the transcript, and only the conversation's own", async () => {
    const { userId, profileId, conversationId, stamp } = await seedConversation(tx);
    const earlier = await userRow(conversationId, stamp);
    const later = await userRow(conversationId, stamp);
    const other = (
      await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      )
    ).id;
    const otherRow = await userRow(other, stamp);
    // Inserted out of transcript order.
    for (const [conversation, opener, text] of [
      [conversationId, later, "later"],
      [conversationId, earlier, "earlier"],
      [other, otherRow, "other"],
    ] as const) {
      await tx((trx) =>
        store.insertOrRecoverSystemPromptSnapshot(trx, snapshot(conversation, opener, text)),
      );
    }

    const latest = await tx((trx) => store.getLatestSystemPromptSnapshot(trx, conversationId));
    expect(latest?.rendered).toBe("later");
    const none = (
      await tx((trx) =>
        conversationStore.createConversation(trx, { userId, profileId, isPrivate: true }),
      )
    ).id;
    await expect(
      tx((trx) => store.getLatestSystemPromptSnapshot(trx, none)),
    ).resolves.toBeUndefined();
  });

  it("finds a snapshot by the row that opened it, and reads it by id", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const earlier = await userRow(conversationId, stamp);
    const opener = await userRow(conversationId, stamp);
    const { row } = await tx((trx) =>
      store.insertOrRecoverSystemPromptSnapshot(trx, snapshot(conversationId, opener, "first")),
    );

    await expect(
      tx((trx) => store.findSystemPromptSnapshot(trx, conversationId, opener)),
    ).resolves.toEqual(row);
    await expect(
      tx((trx) => store.findSystemPromptSnapshot(trx, conversationId, earlier)),
    ).resolves.toBeUndefined();
    await expect(tx((trx) => store.getSystemPromptSnapshot(trx, row.id))).resolves.toEqual(row);
  });

  it("keeps the attachment cutoff an epoch opens with", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const earlier = await userRow(conversationId, stamp);
    const opener = await userRow(conversationId, stamp);

    await tx((trx) =>
      store.insertOrRecoverSystemPromptSnapshot(trx, {
        ...snapshot(conversationId, opener, "first"),
        attachmentCutoff: earlier,
      }),
    );

    const latest = await tx((trx) => store.getLatestSystemPromptSnapshot(trx, conversationId));
    expect(latest?.attachmentCutoff).toBe(earlier);
  });

  it("keeps the reason an epoch opens for", async () => {
    const { conversationId, stamp } = await seedConversation(tx);
    const opener = await userRow(conversationId, stamp);

    await tx((trx) =>
      store.insertOrRecoverSystemPromptSnapshot(trx, {
        ...snapshot(conversationId, opener, "first"),
        reason: "attachments",
      }),
    );

    const latest = await tx((trx) => store.getLatestSystemPromptSnapshot(trx, conversationId));
    expect(latest?.reason).toBe("attachments");
  });

  it("refuses a snapshot opened by a message that doesn't exist", async () => {
    const { conversationId } = await seedConversation(tx);
    await expect(
      tx((trx) =>
        store.insertOrRecoverSystemPromptSnapshot(
          trx,
          snapshot(conversationId, "019d0000-0000-7000-8000-000000000999", "orphan"),
        ),
      ),
    ).rejects.toThrow();
  });
});

describe("scheduled skills' results", () => {
  const SENT = { status: "sent" } as const;

  async function setup() {
    const seeded = await seedConversation(tx);
    const { userId, profileId, conversationId, stamp } = seeded;
    const say = async () =>
      (
        await tx((trx) =>
          store.insertMessage(trx, {
            conversationId,
            role: "user",
            content: "hello",
            lastInboundMessageId: "019d0000-0000-7000-8000-000000000001",
            firstInboundMessageId: null,
            ...stamp,
          }),
        )
      ).id;
    const place = (text: string, outcome: Parameters<typeof seedSkillResult>[1]["outcome"]) =>
      seedSkillResult(tx, { userId, profileId, conversationId, text, outcome });
    const unshown = (turnRowId: string) =>
      tx((trx) => store.listUnshownSkillResults(trx, { conversationId, turnRowId, profileId }));
    const mark = (messageId: string, ids: ReadonlyArray<string>, older: boolean) =>
      tx((trx) =>
        store.markSkillResultsShown(trx, { conversationId, profileId, messageId, ids, older }),
      );
    return { userId, conversationId, profileId, say, place, unshown, mark };
  }

  it("lists what no turn has shown, oldest first, with whether a chat took it", async () => {
    const { say, place, unshown } = await setup();
    const sent = await place("EUR 1.09", SENT);
    const lost = await place("EUR 1.10", { status: "failed", reason: "outcome_lost" });
    await place("EUR 1.11", null);

    expect((await unshown(await say())).latest).toEqual([
      {
        id: sent,
        skillName: "rates",
        text: "EUR 1.09",
        delivered: true,
        createdAt: expect.any(Date),
      },
      {
        id: lost,
        skillName: "rates",
        text: "EUR 1.10",
        delivered: false,
        createdAt: expect.any(Date),
      },
    ]);
  });

  it("gives a result to one turn, and to that turn again", async () => {
    const { say, place, unshown, mark } = await setup();
    const id = await place("EUR 1.09", SENT);
    const [first, second] = [await say(), await say()];

    await mark(first, [id], false);
    await mark(second, [id], false);

    expect((await unshown(first)).latest.map((result) => result.id)).toEqual([id]);
    expect((await unshown(second)).latest).toEqual([]);
  });

  it("reads the newest and counts the older ones, which marking them takes along", async () => {
    const { say, place, unshown, mark } = await setup();
    const placed: string[] = [];
    for (let i = 0; i < SKILL_RESULTS_SHOWN + 2; i++) placed.push(await place(`EUR ${i}`, SENT));
    const [first, second] = [await say(), await say()];

    const { latest, older } = await unshown(first);
    const ids = latest.map((result) => result.id);
    expect(ids).toEqual(placed.slice(2));
    expect(older).toBe(2);

    await mark(first, ids, true);
    expect(await unshown(second)).toMatchObject({ latest: [], older: 0 });
    // The turn that has them reads the same again.
    expect(await unshown(first)).toMatchObject({ latest, older });
  });

  it("marks a result whose profile turned private after the turn read it", async () => {
    const { conversationId, profileId, say, place, unshown } = await setup();
    const id = await place("EUR 1.09", SENT);
    const messageId = await say();
    await db.update(profiles).set({ name: "own", private: true }).where(eq(profiles.id, profileId));
    const other = await seedProfile(tx);

    await tx((trx) =>
      store.markSkillResultsShown(trx, {
        conversationId,
        profileId: other,
        messageId,
        ids: [id],
        older: false,
      }),
    );

    expect((await unshown(await say())).latest).toEqual([]);
  });

  it("leaves an older result it didn't count, and a private profile's, for a later turn", async () => {
    const { userId, conversationId, profileId, say, place, unshown, mark } = await setup();
    const settledSince = await place("EUR 1.08", SENT);
    const id = await place("EUR 1.09", SENT);
    const messageId = await say();
    await mark(messageId, [id], false);
    expect((await unshown(await say())).latest.map((result) => result.id)).toEqual([settledSince]);

    await db.update(profiles).set({ name: "own", private: true }).where(eq(profiles.id, profileId));
    const other = await seedProfile(tx);
    const newer = await seedSkillResult(tx, {
      userId,
      profileId: other,
      conversationId,
      text: "EUR 1.10",
      outcome: SENT,
    });
    await tx((trx) =>
      store.markSkillResultsShown(trx, {
        conversationId,
        profileId: other,
        messageId,
        ids: [newer],
        older: true,
      }),
    );
    expect((await unshown(await say())).latest.map((result) => result.id)).toEqual([settledSince]);
  });

  it("keeps a private profile's result from a turn of another profile", async () => {
    const { conversationId, profileId, say, place, unshown } = await setup();
    const turnRowId = await say();
    await place("EUR 1.09", SENT);
    const ofAnother = () =>
      tx((trx) =>
        store.listUnshownSkillResults(trx, { conversationId, turnRowId, profileId: turnRowId }),
      );
    expect((await ofAnother()).latest).toHaveLength(1);

    await db.update(profiles).set({ private: true }).where(eq(profiles.id, profileId));

    expect(await ofAnother()).toMatchObject({ latest: [], older: 0 });
    expect((await unshown(turnRowId)).latest).toHaveLength(1);
  });

  it("lists every one for the conversation's history, being sent or shown alike", async () => {
    const { conversationId, say, place, mark } = await setup();
    const shown = await place("EUR 1.09", SENT);
    const sending = await place("EUR 1.10", null);
    const messageId = await say();
    await mark(messageId, [shown], false);

    expect(await tx((trx) => store.listSkillResults(trx, conversationId))).toEqual([
      { id: shown, skillName: "rates", text: "EUR 1.09" },
      { id: sending, skillName: "rates", text: "EUR 1.10" },
    ]);
  });

  it("counts a result later than the last message as the conversation's activity", async () => {
    const { conversationId, say, place } = await setup();
    const lastActive = () => tx((trx) => store.getLastMessageTime(trx, conversationId));
    await place("EUR 1.09", SENT);
    expect(await lastActive()).toBeUndefined();

    await say();
    await db.execute(sql`UPDATE messages SET created_at = now() - interval '2 hours'`);
    const [result] = await db.select().from(skillRunMessages);
    expect(await lastActive()).toEqual(expectDefined(result, "the result").createdAt);

    await say();
    expect(expectDefined(await lastActive(), "the last activity").getTime()).toBeGreaterThan(
      expectDefined(result, "the result").createdAt.getTime(),
    );
  });
});

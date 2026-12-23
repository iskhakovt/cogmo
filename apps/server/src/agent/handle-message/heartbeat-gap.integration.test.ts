/**
 * The heartbeat rule (design/turn-workflow.md → Activities → Heartbeats) under
 * the heaviest load one worker carries: three turns in three conversations,
 * through `turnWorkflow` and the bindings `cogmo serve` runs, their long
 * attempts overlapping on the one event loop they share.
 *
 * - Attachments: `prepareTurn` over an arrival of noise PNGs just under
 *   `MAX_INBOUND_FILE_BYTES` each, more than `LARGEST_ATTACHMENT_BUDGET_BYTES`
 *   admits, normalized through sharp, and a text document of that size, cut
 *   by counted tokens.
 * - Transcript: `llmIteration` at the turn's last iteration, `MAX_ITERATIONS`,
 *   after earlier iterations of `MAX_CALLS` tool calls each, over a history
 *   whose attachments fill the budget and render through `readBase64`.
 * - Skill: `toolCall` on a wasm-tier skill that calls `ctx` in a loop, each
 *   call an IPC frame the host parses and an audit row it writes, and returns
 *   every answer.
 *
 * The transcript turn's last request waits until the other two attempts have
 * started and then streams slowly, so all three run together. Every attempt
 * of a heartbeating activity is sampled with the beat record `heartbeating`
 * keeps (`maxBeatGapMs`, as its end line carries it); the test fails on one
 * with no beat, prints the longest gap, and asserts the rule: the timeout is
 * at least twice that gap and never below the floor, at a 5 s interval.
 *
 * The cassette is synthetic, keyed on each profile's base prompt and the
 * request's position; `count_tokens` is answered here, by an estimate that
 * prices an image as Anthropic does rather than by its base64.
 */

import { randomBytes, randomUUID } from "node:crypto";
import { Context } from "@temporalio/activity";
import { arrayContains, count, eq } from "drizzle-orm";
import * as R from "remeda";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { db } from "../../db/index.js";
import { bootstrap } from "../../index.js";
import { AnthropicProvider } from "../../llm/anthropic.js";
import { LARGEST_ATTACHMENT_BUDGET_BYTES } from "../../llm/attachment-limits.js";
import { logger } from "../../logger.js";
import { buildInboundArrivedEvent } from "../../temporal/events.js";
import { type BeatRecord, beatRecordOf } from "../../temporal/heartbeat.js";
import {
  createTemporalWorker,
  productionWorkflowBundle,
  type TemporalWorker,
  type TemporalWorkerOptions,
} from "../../temporal/worker.js";
import { expectDefined, expectOk } from "../../test/assertions.js";
import { CASSETTE_CHAT_MODEL } from "../../test/cassette-model.js";
import { fileLlmockUrl } from "../../test/integration-file.js";
import { createIsolatedUser } from "../../test/isolated-user.js";
import { fileTemporal } from "../../test/worker-temporal.js";
import { channelSessions, inboundMessages } from "../../transport/store/schema.js";
import { loadSharp } from "../attachments/image-runtime.js";
import { type InboundContent, MAX_INBOUND_FILE_BYTES } from "../conversation/inbound-content.js";
import { messages, turns, turnToolResults } from "../store/schema.js";
import { base64Bytes, isAttachmentRef } from "../stored-content.js";
import { TURN_HEARTBEAT_TIMEOUT } from "./activity-options.js";
import { turnAttemptKeys } from "./attempt-keys.js";
import { MAX_ITERATIONS } from "./turn-plan.js";

/** `heartbeating`'s interval in the turn's bindings. */
const INTERVAL_MS = 5_000;
/** The heartbeat rule's floor. */
const FLOOR_MS = 15_000;
/** The tool calls each earlier iteration of the transcript turn makes: one iteration's most. */
const MAX_CALLS = 64;
/** A noise PNG of this edge, stored without compression, stays under `MAX_INBOUND_FILE_BYTES`. */
const IMAGE_EDGE = 2_600;
/** Images per arrival: more than the budget admits once normalized. */
const IMAGES = 6;
/** The skill the third turn calls, and the `ctx` calls it makes (the cassette's `calls`). */
const SKILL = "ctx_loop";
const TURN_TIMEOUT_MS = 600_000;

/** Each workload's profile, whose base prompt keys its cassette file. */
const WORKLOADS = {
  attachments: {
    basePrompt: "You are the heartbeat-gap attachments workload.",
    toolSet: [],
  },
  transcript: {
    basePrompt: "You are the heartbeat-gap transcript workload.",
    toolSet: ["get_current_time", "list_files", "read_file"],
  },
  skill: {
    basePrompt: "You are the heartbeat-gap skill workload.",
    toolSet: [SKILL],
  },
} as const;
type Workload = keyof typeof WORKLOADS;

const SKILL_MANIFEST = `---
name: ${SKILL}
description: calls ctx in a loop and returns every answer
tier: wasm
resources:
  wall_clock_s: 300
inputs:
  type: object
  properties:
    calls:
      type: integer
  required:
    - calls
---
`;

const SKILL_BODY = `
async def run(inputs, ctx):
    stamps = []
    for _ in range(inputs["calls"]):
        stamps.append(await ctx.now())
    return {"stamps": stamps}
`;

/** One attempt of a heartbeating activity: when it ran, and `heartbeating`'s record of its beats. */
interface Sample {
  activityType: string;
  turnId: string;
  iteration: number | null;
  attempt: number;
  startedAt: number;
  endedAt: number | null;
  record: Readonly<BeatRecord> | undefined;
}

const HEARTBEATING: ReadonlySet<string> = new Set([
  "prepareTurn",
  "llmIteration",
  "toolCall",
  "degradedReply",
]);

const samples: Sample[] = [];

const ActivityArgSchema = z.looseObject({
  turnId: z.string(),
  iteration: z.number().optional(),
});

/**
 * `run` with each attempt sampled: when it started and settled, and the beat
 * record `heartbeating` kept on its `Context`, the one its end line carries.
 */
function sampled(
  activityType: string,
  run: (...args: never[]) => Promise<unknown>,
): (...args: never[]) => Promise<unknown> {
  return async (...args) => {
    const context = Context.current();
    const { turnId, iteration } = ActivityArgSchema.parse(args[0]);
    const sample: Sample = {
      activityType,
      turnId,
      iteration: iteration ?? null,
      attempt: context.info.attempt,
      startedAt: performance.now(),
      endedAt: null,
      record: undefined,
    };
    samples.push(sample);
    try {
      return await run(...args);
    } finally {
      sample.endedAt = performance.now();
      sample.record = beatRecordOf(context);
    }
  };
}

function withSamples(
  groups: TemporalWorkerOptions["activities"],
): TemporalWorkerOptions["activities"] {
  return groups.map((group) =>
    R.mapValues(group, (run, name) => (HEARTBEATING.has(name) ? sampled(name, run) : run)),
  );
}

/** Resolves once the other two attempts the transcript turn's last request waits for have started. */
let othersStarted: () => boolean = () => false;

async function until(done: () => boolean, timeoutMs: number): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!done() && performance.now() < deadline) await sleep(200);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** How many assistant messages a Messages request carries: its iteration's position in the cassette. */
function assistantMessages(body: string): number {
  return body.split('"role":"assistant"').length - 1;
}

/** A request body with every attachment's base64 emptied. */
function withoutBase64(body: string): string {
  return body.replace(/"data":"[A-Za-z0-9+/=]*"/g, '"data":""');
}

/**
 * Anthropic's count for a request: an image at its 1,600-token ceiling, the
 * rest at four characters a token. llmock's own stub counts every byte, so a
 * request carrying the budget's base64 would read as millions of tokens.
 */
function countTokens(body: string): Response {
  const images = body.split('"type":"image"').length - 1;
  return Response.json({
    input_tokens: Math.ceil(withoutBase64(body).length / 4) + 1_600 * images,
  });
}

/**
 * The provider's network: `count_tokens` answered here, and a Messages request
 * sent on to llmock once the SDK has built it, without its base64, which
 * llmock's 10 MiB body cap refuses and no fixture reads. The transcript turn's
 * last request waits for the other two attempts to start.
 */
async function providerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const request = new Request(input, init);
  const path = new URL(request.url).pathname;
  const body = await request.text();
  if (path.endsWith("/v1/messages/count_tokens")) return countTokens(body);
  if (
    body.includes(WORKLOADS.transcript.basePrompt) &&
    assistantMessages(body) === MAX_ITERATIONS
  ) {
    await until(() => othersStarted(), 300_000);
  }
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  return fetch(request.url, {
    method: request.method,
    headers,
    signal: request.signal,
    ...(body !== "" && { body: withoutBase64(body) }),
  });
}

let bootstrapped: Awaited<ReturnType<typeof bootstrap>>;
let worker: TemporalWorker;
let running: Promise<void>;
let userId: string;
let channelId: string;
const profileIds = new Map<Workload, string>();

beforeAll(async () => {
  bootstrapped = await bootstrap({
    // First-party, so the route's attachment budget is the largest any route allows.
    providerOverride: new AnthropicProvider("test-key", fileLlmockUrl(), {
      fetch: providerFetch,
      firstParty: true,
    }),
  });
  const { temporal, dispatcher, publisher } = bootstrapped.orchestration;
  worker = await createTemporalWorker({
    connection: temporal.connection,
    namespace: temporal.namespace,
    taskQueue: fileTemporal().taskQueue,
    dispatcher,
    publisher,
    activities: withSamples(bootstrapped.temporalActivities),
    workflowBundle: await productionWorkflowBundle(logger),
    shutdownGraceTime: "1s",
    logger,
    sinks: {},
    attemptKeys: turnAttemptKeys,
  });
  running = worker.run();

  const { runInTx, agentStore, transportStore, skillRunner } = bootstrapped;
  userId = await createIsolatedUser(db);
  for (const [workload, { basePrompt, toolSet }] of R.entries(WORKLOADS)) {
    const profile = await runInTx(async (tx) => {
      const created = await agentStore
        .createProfile(tx, {
          userId,
          name: `heartbeat-gap-${workload}`,
          basePrompt,
          model: CASSETTE_CHAT_MODEL,
          toolSet: [...toolSet],
        })
        .then(expectOk);
      return agentStore.updateProfile(tx, created.id, { autoRecall: "off" }).then(expectOk);
    });
    profileIds.set(workload, profile.id);
  }
  const channel = await runInTx((tx) => transportStore.getChannelByType(tx, "direct"));
  channelId = expectDefined(channel, "seeded direct channel").id;
  await skillRunner.__registerForTests({
    name: SKILL,
    manifestSource: SKILL_MANIFEST,
    body: SKILL_BODY,
  });
}, 300_000);

afterAll(async () => {
  worker?.shutdown();
  await running;
  await bootstrapped?.orchestration.temporal.close();
});

interface Conversation {
  id: string;
  sessionId: string;
}

async function startConversation(workload: Workload): Promise<Conversation> {
  const { runInTx, agentStore } = bootstrapped;
  const profileId = expectDefined(profileIds.get(workload), `${workload} profile`);
  const { id } = await runInTx((tx) =>
    agentStore.createConversation(tx, { userId, profileId, isPrivate: true }),
  );
  const [session] = await db
    .insert(channelSessions)
    .values({
      channelId,
      platformAddress: `heartbeat-gap-${id}`,
      conversationId: id,
      status: "active",
      receive: "routed",
    })
    .returning({ id: channelSessions.id });
  return { id, sessionId: expectDefined(session, "channel session row").id };
}

/** Arrive one user message; resolves to its inbound row's id. */
async function arrive(conversation: Conversation, content: InboundContent): Promise<string> {
  const [inbound] = await db
    .insert(inboundMessages)
    .values({
      channelSessionId: conversation.sessionId,
      conversationId: conversation.id,
      content,
      platformTs: new Date(),
      source: "user",
      batchStatus: "pending",
    })
    .returning({ id: inboundMessages.id });
  const inboundId = expectDefined(inbound, "inbound row").id;
  await bootstrapped.orchestration.publisher.send(
    buildInboundArrivedEvent({ conversationId: conversation.id, inboundMessageId: inboundId }),
  );
  return inboundId;
}

/** The turn that took `inboundId`, once admission has written it. */
async function turnOf(inboundId: string): Promise<{ id: string; status: string }> {
  for (;;) {
    const [turn] = await db
      .select({ id: turns.id, status: turns.status })
      .from(turns)
      .where(arrayContains(turns.inboundIds, [inboundId]));
    if (turn !== undefined) return turn;
    await sleep(200);
  }
}

async function completed(inboundId: string): Promise<string> {
  const deadline = performance.now() + TURN_TIMEOUT_MS;
  for (;;) {
    const turn = await turnOf(inboundId);
    if (turn.status === "completed") return turn.id;
    if (turn.status === "failed") throw new Error(`turn ${turn.id} failed`);
    if (performance.now() > deadline) throw new Error(`turn ${turn.id} still ${turn.status}`);
    await sleep(500);
  }
}

/**
 * An arrival of `IMAGES` noise PNGs and a text document, each just under
 * `MAX_INBOUND_FILE_BYTES`, stored as an adapter stores them.
 */
async function attachmentsArrival(
  images: ReadonlyArray<Buffer>,
  text: Buffer,
): Promise<InboundContent> {
  const { attachmentStore } = bootstrapped;
  // Fresh keys, so arrival decodes every original rather than reusing a record.
  const arrival = randomUUID();
  const document = await attachmentStore.put(`inbound/${arrival}-notes`, text, "text/plain");
  const paths = await Promise.all(
    images.map((png, i) => attachmentStore.put(`inbound/${arrival}-${i}`, png, "image/png")),
  );
  return [
    { type: "text", text: "Here are the photos and my notes." },
    { type: "document", path: document, mediaType: "text/plain", name: "notes.txt" },
    ...paths.map((path) => ({ type: "image" as const, path, mediaType: "image/png" })),
  ];
}

async function noiseImages(): Promise<Buffer[]> {
  const sharp = await loadSharp();
  return Promise.all(
    R.range(0, IMAGES).map(() =>
      sharp(randomBytes(IMAGE_EDGE * IMAGE_EDGE * 3), {
        raw: { width: IMAGE_EDGE, height: IMAGE_EDGE, channels: 3 },
      })
        .png({ compressionLevel: 0 })
        .toBuffer(),
    ),
  );
}

/** ASCII prose of `MAX_INBOUND_FILE_BYTES`. */
function noteText(): Buffer {
  const line = "The quarterly notes list every room, its fixtures and what each one needs next.\n";
  return Buffer.from(line.repeat(Math.floor(MAX_INBOUND_FILE_BYTES / line.length)));
}

/** What a turn's user row stores of its arrival: its refs' base64 and each placeholder. */
async function storedArrival(
  turnId: string,
): Promise<{ base64Bytes: number; refs: number; placeholders: string[] }> {
  const [row] = await db
    .select({ content: messages.content })
    .from(messages)
    .innerJoin(turns, eq(turns.userMessageId, messages.id))
    .where(eq(turns.id, turnId));
  const { content } = expectDefined(row, "user row");
  if (typeof content === "string") return { base64Bytes: 0, refs: 0, placeholders: [] };
  const refs = content.filter(isAttachmentRef);
  return {
    base64Bytes: R.sumBy(refs, (ref) => base64Bytes(ref)),
    refs: refs.length,
    placeholders: content.flatMap((block) =>
      block.type === "text" && block.harness === "attachment_placeholder" ? [block.text] : [],
    ),
  };
}

function timeoutMs(): number {
  const seconds = /^(\d+)s$/.exec(TURN_HEARTBEAT_TIMEOUT)?.[1];
  return Number(expectDefined(seconds, `${TURN_HEARTBEAT_TIMEOUT} in seconds`)) * 1000;
}

describe("the turn's heartbeat timeout", () => {
  it(
    "is at least twice the longest gap between beats while the heaviest attempts overlap",
    async () => {
      const images = await noiseImages();
      const text = noteText();
      for (const png of images) expect(png.length).toBeLessThanOrEqual(MAX_INBOUND_FILE_BYTES);

      // The transcript's history: an arrival that fills the attachment budget.
      const transcript = await startConversation("transcript");
      const history = await completed(
        await arrive(transcript, await attachmentsArrival(images, text)),
      );

      const attachments = await startConversation("attachments");
      const skill = await startConversation("skill");
      const turnIds = new Map<Workload, string>();
      othersStarted = () =>
        samples.some(
          (s) => s.activityType === "prepareTurn" && s.turnId === turnIds.get("attachments"),
        ) &&
        samples.some((s) => s.activityType === "toolCall" && s.turnId === turnIds.get("skill"));

      const lastInbound = await arrive(transcript, "Check the clocks, the folders and the notes.");
      // The other two arrive while the transcript turn's later iterations run.
      await until(
        () =>
          samples.some(
            (s) => s.activityType === "llmIteration" && (s.iteration ?? 0) >= MAX_ITERATIONS - 2,
          ),
        TURN_TIMEOUT_MS,
      );
      const [attachmentsInbound, skillInbound] = await Promise.all([
        arrive(attachments, await attachmentsArrival(images, text)),
        arrive(skill, "Run the ctx loop."),
      ]);
      turnIds.set("attachments", (await turnOf(attachmentsInbound)).id);
      turnIds.set("skill", (await turnOf(skillInbound)).id);

      const [lastTurn, attachmentsTurn, skillTurn] = await Promise.all([
        completed(lastInbound),
        completed(attachmentsInbound),
        completed(skillInbound),
      ]);

      // Every heartbeating attempt has a beat record.
      const heartbeating = samples.filter((s) => HEARTBEATING.has(s.activityType));
      const unsampled = heartbeating.filter((s) => (s.record?.beats ?? 0) === 0);
      expect(unsampled.map((s) => `${s.activityType}#${s.attempt}`)).toEqual([]);

      const heaviest = {
        attachments: expectDefined(
          heartbeating.findLast(
            (s) => s.activityType === "prepareTurn" && s.turnId === attachmentsTurn,
          ),
          "the attachments turn's prepareTurn",
        ),
        transcript: expectDefined(
          heartbeating.findLast(
            (s) =>
              s.activityType === "llmIteration" &&
              s.turnId === lastTurn &&
              s.iteration === MAX_ITERATIONS,
          ),
          "the transcript turn's last llmIteration",
        ),
        skill: expectDefined(
          heartbeating.findLast((s) => s.activityType === "toolCall" && s.turnId === skillTurn),
          "the skill turn's toolCall",
        ),
      };
      const arrivals = {
        history: await storedArrival(history),
        attachments: await storedArrival(attachmentsTurn),
      };
      // Where all three ran at once.
      const together =
        Math.min(...R.values(heaviest).map((s) => s.endedAt ?? 0)) -
        Math.max(...R.values(heaviest).map((s) => s.startedAt));
      const largest = Math.max(...heartbeating.map((s) => s.record?.maxBeatGapMs ?? 0));
      console.info(
        "[heartbeat-gap]",
        JSON.stringify({
          largestGapMs: largest,
          timeoutMs: timeoutMs(),
          attempts: heartbeating.length,
          togetherMs: Math.round(together),
          arrivals,
          heaviest: R.mapValues(heaviest, (s) => ({
            activityType: s.activityType,
            attempt: s.attempt,
            beats: s.record?.beats,
            durationMs: Math.round((s.endedAt ?? 0) - s.startedAt),
            maxBeatGapMs: s.record?.maxBeatGapMs,
          })),
        }),
      );

      // The load is what the file says it is.
      const [toolResults] = await db
        .select({ n: count() })
        .from(turnToolResults)
        .where(eq(turnToolResults.turnId, lastTurn));
      expect(toolResults?.n).toBe((MAX_ITERATIONS - 1) * MAX_CALLS);
      for (const arrival of R.values(arrivals)) {
        expect(arrival.base64Bytes).toBeGreaterThan(LARGEST_ATTACHMENT_BUDGET_BYTES / 2);
      }

      // The three ran together, each through several beats.
      expect(together).toBeGreaterThanOrEqual(2 * INTERVAL_MS);
      for (const sample of R.values(heaviest)) {
        const { beats, maxBeatGapMs } = expectDefined(sample.record, "a beat record");
        const durationMs = expectDefined(sample.endedAt, "a settled attempt") - sample.startedAt;
        expect(beats).toBeGreaterThanOrEqual(3);
        // A gap is never shorter than the interval, and the beats come about once an interval.
        expect(maxBeatGapMs).toBeGreaterThanOrEqual(INTERVAL_MS - 50);
        expect(beats - 1).toBeGreaterThanOrEqual(Math.floor(durationMs / (1.5 * INTERVAL_MS)));
      }

      expect(timeoutMs()).toBeGreaterThanOrEqual(Math.max(FLOOR_MS, 2 * largest));
    },
    3 * TURN_TIMEOUT_MS,
  );
});
